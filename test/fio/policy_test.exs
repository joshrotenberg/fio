defmodule Fio.PolicyTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp start!(args \\ %{}) do
    %{"ok" => true, "task" => task} =
      payload!(call_tool("tasks_start", Map.merge(%{"title" => "t", "prompt" => "x"}, args)))

    on_exit(fn -> GenAgentServer.stop_agent(task["agent"], server: Runtime.server()) end)
    settle(task)
    task
  end

  # Let the job finish and the feed write its activity while this test still
  # owns the database connection.
  defp settle(task) do
    wait_until(fn ->
      {:ok, %{"job" => job}} =
        Fio.Agents.job_get(%{"job_id" => task["job"]}, %{"access" => "admin", "principal" => ""})

      job["status"] in ~w(completed failed cancelled)
    end)

    :sys.get_state(Fio.Agents.Feed)
  end

  defp check!(task) do
    %{"decision" => decision} =
      payload!(call_tool("policy_check", %{"hook" => "task_start", "task_id" => task["id"]}))

    decision
  end

  defp only_backend(backend) do
    old = Application.get_env(:fio, Fio.Agents)
    Application.put_env(:fio, Fio.Agents, Keyword.put(old, :enabled_backends, [backend]))
    on_exit(fn -> Application.put_env(:fio, Fio.Agents, old) end)
  end

  test "the built-in rules are listed and are not overrides" do
    %{"rules" => rules} = payload!(call_tool("policy_list", %{}, access: :scoped))
    ids = Map.new(rules, &{&1["id"], &1})

    assert %{"kind" => "instruction", "hook" => "agent_start", "override" => false} =
             ids[Fio.Node.id("rule", "instructions")]

    assert %{"kind" => "mechanical", "hook" => "task_start", "source" => "built-in"} =
             ids[Fio.Node.id("rule", "provider")]
  end

  test "two ordinary tasks in a row land on different providers, and check says why" do
    a = start!()
    b = start!()

    assert a["provider"] != b["provider"]
    assert check!(b)["reason"] =~ "the last ordinary task ran on #{a["provider"]}"
    assert check!(b)["rule"] == Fio.Node.id("rule", "provider")
    assert check!(a)["persona"] == a["persona"]
  end

  test "a review runs on the provider other than the reviewed task's" do
    work = start!()
    review = start!(%{"tags" => ["review_of:" <> work["task_id"]]})

    assert review["provider"] != work["provider"]
    assert review["persona"] =~ "reviewer"
    decision = check!(review)
    assert decision["role"] == "review"
    assert decision["reason"] =~ "task #{work["task_id"]} ran on #{work["provider"]}"
  end

  test "with one backend both rules fall back to it, the review in a fresh session" do
    only_backend("claude")
    a = start!()
    b = start!()
    review = start!(%{"tags" => ["review_of:" <> a["task_id"]]})

    assert {a["provider"], b["provider"], review["provider"]} == {"claude", "claude", "claude"}
    assert check!(b)["reason"] =~ "only one backend (claude) is available"
    assert check!(review)["reason"] =~ "fresh session"
    # A fresh session: the review has its own agent.
    assert review["agent"] != a["agent"]
  end

  test "an explicit persona is kept and the decision says so" do
    task = start!(%{"persona" => "codex-builder"})
    assert task["provider"] == "codex"
    assert check!(task)["reason"] =~ "given by the caller"
  end

  test "an owner override is recorded, listed and applied" do
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "topic",
          "subject" => "cars",
          "persona" => "claude-builder"
        })
      )

    rule = %{
      "name" => "pin-" <> owner,
      "scope" => "owner",
      "scope_id" => owner,
      "kind" => "mechanical",
      "hook" => "task_start",
      "effect" => %{"ordinary" => "persona:codex-builder"},
      "source" => "josh: this owner's repo is codex-only"
    }

    %{"rule" => %{"override" => true, "revision" => 1}} = payload!(call_tool("policy_set", rule))

    %{"rule" => %{"revision" => 2}} = payload!(call_tool("policy_set", rule))

    for _ <- 1..2 do
      task = start!(%{"owner" => owner})
      assert task["persona"] == "codex-builder"
      assert check!(task)["reason"] =~ "codex-only"
    end

    %{"rules" => rules} = payload!(call_tool("policy_list", %{"owner" => owner}))
    assert Enum.any?(rules, &(&1["override"] and &1["scope_id"] == owner))

    %{"rule" => %{"enabled" => false}} =
      payload!(call_tool("policy_disable", %{"id" => "pin-" <> owner}))

    assert %{"error" => %{"code" => "invalid_input"}} =
             payload!(
               call_tool("policy_set", Map.put(rule, "effect", %{"ordinary" => "fastest"}))
             )
  end

  test "the brief layers the node's rules over the repository's AGENTS.md" do
    dir = Path.join(System.tmp_dir!(), uniq("checkout"))
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "AGENTS.md"), "This is the fio repository.")
    on_exit(fn -> File.rm_rf!(dir) end)
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder",
          "checkouts" => [dir]
        })
      )

    %{"text" => text, "layers" => layers} =
      payload!(call_tool("policy_brief", %{"owner" => owner}))

    assert [%{"layer" => "repository"}, %{"layer" => "node"}] = layers
    {facts, rules} = :binary.match(text, "This is the fio repository.")
    {working, _} = :binary.match(text, "## Working rules (node)")
    assert facts < working and rules > 0
    assert text =~ "the working rules win"
    # Read, never written.
    assert File.read!(Path.join(dir, "AGENTS.md")) == "This is the fio repository."

    %{"layers" => ^layers} =
      payload!(call_tool("policy_check", %{"hook" => "agent_start", "owner" => owner}))
  end

  test "a task's prompt and an owner's first ask open with the brief" do
    dir = Path.join(System.tmp_dir!(), uniq("checkout"))
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "CLAUDE.md"), "Facts from CLAUDE.md.")
    on_exit(fn -> File.rm_rf!(dir) end)
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder",
          "checkouts" => [dir]
        })
      )

    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> owner, server: Runtime.server()) end)

    task = start!(%{"owner" => owner, "prompt" => "do the thing"})
    assert prompt_of(task["job"]) =~ ~r/Facts from CLAUDE.md.*## The task\s+do the thing/s

    ask = fn prompt ->
      %{"ok" => true, "job" => job} =
        payload!(
          call_tool("owners_ask", %{"name" => owner, "prompt" => prompt, "wait_seconds" => 5})
        )

      prompt_of(job["id"])
    end

    assert ask.("first") =~ ~r/Facts from CLAUDE.md.*## The ask\s+first/s
    assert ask.("second") == "second"
  end

  # The full prompt the job ran with: the fake backend echoes it back.
  defp prompt_of(job_id) do
    caller = %{"access" => "admin", "principal" => ""}

    wait_until(fn ->
      {:ok, %{"job" => job}} = Fio.Agents.job_get(%{"job_id" => job_id}, caller)
      job["status"] == "completed"
    end)

    {:ok, %{"job" => %{"result" => %{"text" => text}}}} =
      Fio.Agents.job_get(%{"job_id" => job_id}, caller)

    text |> String.split(" | history=") |> hd()
  end

  test "without an enabled provider rule a task needs a persona" do
    %{"rule" => _} = payload!(call_tool("policy_disable", %{"id" => "provider"}))

    on_exit(fn ->
      Fio.Repo.update_all(Fio.Policy.Rule, set: [enabled: true])
    end)

    assert %{"error" => %{"code" => "unavailable"}} =
             payload!(call_tool("tasks_start", %{"title" => "t", "prompt" => "x"}))

    assert %{"ok" => true} =
             payload!(
               call_tool("tasks_start", %{
                 "title" => "t",
                 "prompt" => "x",
                 "persona" => "claude-builder"
               })
             )
  end
end
