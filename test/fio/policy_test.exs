defmodule Fio.PolicyTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  # Routing counts only backends whose CLI system_doctor finds signed in.
  setup do
    claude_signed_in(true)
    on_exit(fn -> :persistent_term.erase({Fio.System, :doctor}) end)
    :ok
  end

  defp claude_signed_in(signed_in?) do
    Fio.FakeProviders.reset()
    Fio.FakeProviders.reply("claude", ~s({"loggedIn": #{signed_in?}, "authMethod": "fake"}))
    Fio.FakeProviders.reply("codex", "Logged in using a fake\n")
    :persistent_term.erase({Fio.System, :doctor})
  end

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

  test "a backend whose CLI is signed out is left out of routing" do
    claude_signed_in(false)
    a = start!()
    b = start!()
    review = start!(%{"tags" => ["review_of:" <> a["task_id"]]})

    assert {a["provider"], b["provider"], review["provider"]} == {"codex", "codex", "codex"}
    assert check!(b)["reason"] =~ "only one backend (codex)"
    assert check!(b)["reason"] =~ "left out: claude: "
    assert check!(review)["reason"] =~ "fresh session"
  end

  test "an owner override of one role leaves the other role to the node" do
    owner = owner!()

    %{"ok" => true} =
      payload!(
        call_tool("policy_set", %{
          "name" => "pin-" <> owner,
          "scope" => "owner",
          # A full owner id is stored as the name.
          "scope_id" => Fio.Node.id("owner", owner),
          "kind" => "mechanical",
          "hook" => "task_start",
          "effect" => %{"ordinary" => "persona:codex-builder"},
          "source" => "test"
        })
      )

    work = start!(%{"owner" => owner})
    assert work["persona"] == "codex-builder"
    review = start!(%{"owner" => owner, "tags" => ["review_of:" <> work["task_id"]]})
    assert review["provider"] == "claude"
    assert check!(review)["rule"] == Fio.Node.id("rule", "provider")
  end

  test "policy_check by task follows tasks_get's restrictions" do
    task = start!()

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(
               call_tool("policy_check", %{"hook" => "task_start", "task_id" => task["id"]},
                 access: {:principal, "owner-a"}
               )
             )
  end

  test "a reused idempotency key with a different request is refused" do
    key = uniq("key")
    first = start!(%{"idempotency_key" => key})
    assert start!(%{"idempotency_key" => key})["task_id"] == first["task_id"]

    assert %{"error" => %{"code" => "conflict", "message" => message}} =
             payload!(
               call_tool("tasks_start", %{
                 "title" => "t",
                 "prompt" => "something else",
                 "idempotency_key" => key
               })
             )

    assert message =~ "different request"
  end

  test "a symlinked or oversized AGENTS.md is not read" do
    dir = Path.join(System.tmp_dir!(), uniq("checkout"))
    git_dir!(dir)
    secret = Path.join(dir, "secret.txt")
    File.write!(secret, "do not leak")
    File.ln_s!(secret, Path.join(dir, "AGENTS.md"))
    File.write!(Path.join(dir, "CLAUDE.md"), String.duplicate("x", 64 * 1024 + 1))
    on_exit(fn -> File.rm_rf!(dir) end)
    owner = owner!(%{"checkouts" => [dir]})

    %{"text" => text, "layers" => layers} =
      payload!(call_tool("policy_brief", %{"owner" => owner}))

    refute text =~ "do not leak"
    refute text =~ "xxxx"
    assert [%{"layer" => "node"}] = layers
  end

  test "a checkout counts as its real path, and only if it is a git working copy" do
    base = Path.join(System.tmp_dir!(), uniq("links"))
    plain = Path.join(base, "plain")
    repo = Path.join(base, "repo")
    File.mkdir_p!(plain)
    git_dir!(repo)
    File.write!(Path.join(plain, "AGENTS.md"), "not a checkout")
    File.write!(Path.join(repo, "AGENTS.md"), "the real repository")
    File.ln_s!(plain, Path.join(base, "to-plain"))
    File.ln_s!(repo, Path.join(base, "to-repo"))
    on_exit(fn -> File.rm_rf!(base) end)

    brief = fn dir ->
      owner = owner!(%{"checkouts" => [Path.join(base, dir)]})
      payload!(call_tool("policy_brief", %{"owner" => owner}))
    end

    refute brief.("to-plain")["text"] =~ "not a checkout"
    %{"text" => text, "layers" => [%{"source" => source} | _]} = brief.("to-repo")
    assert text =~ "the real repository"
    # The source names the resolved path, not the link.
    refute source =~ "to-repo"
  end

  # A real repository with one commit, since a task for an owner makes a
  # worktree of it.
  defp git_dir!(dir) do
    File.mkdir_p!(dir)
    git = fn args -> {_, 0} = System.cmd("git", ["-C", dir | args], stderr_to_stdout: true) end
    git.(~w(init -q -b main))
    git.(~w(-c user.name=t -c user.email=t@t commit -q --allow-empty -m init))
  end

  test "a checkout whose .git is empty, a stray file or a symlink does not count" do
    base = Path.join(System.tmp_dir!(), uniq("notgit"))
    on_exit(fn -> File.rm_rf!(base) end)

    cases = %{
      "empty" => fn d -> File.mkdir_p!(Path.join(d, ".git")) end,
      "file" => fn d -> File.write!(Path.join(d, ".git"), "hello") end,
      "link" => fn d -> File.ln_s!(Path.join(base, "nowhere"), Path.join(d, ".git")) end
    }

    for {name, make} <- cases do
      dir = Path.join(base, name)
      File.mkdir_p!(dir)
      make.(dir)
      File.write!(Path.join(dir, "AGENTS.md"), "leak #{name}")
      owner = owner!(%{"checkouts" => [dir]})
      %{"text" => text} = payload!(call_tool("policy_brief", %{"owner" => owner}))
      refute text =~ "leak", "#{name} .git counted as a working copy"
    end

    # A linked worktree's .git file counts.
    wt = Path.join(base, "worktree")
    File.mkdir_p!(wt)
    File.write!(Path.join(wt, ".git"), "gitdir: /somewhere/.git/worktrees/wt\n")
    File.write!(Path.join(wt, "AGENTS.md"), "worktree facts")
    owner = owner!(%{"checkouts" => [wt]})
    assert payload!(call_tool("policy_brief", %{"owner" => owner}))["text"] =~ "worktree facts"
  end

  test "a checkout saved as ~/... resolves against the home directory" do
    repo = Path.join(System.tmp_dir!(), uniq("homerepo"))
    git_dir!(repo)
    File.write!(Path.join(repo, "AGENTS.md"), "home repo facts")
    on_exit(fn -> File.rm_rf!(repo) end)

    # ~/../../<repo>: from the home directory up to / and down to the repo.
    ups = System.user_home!() |> Path.split() |> length() |> Kernel.-(1)
    saved = "~/" <> String.duplicate("../", ups) <> String.trim_leading(repo, "/")

    owner = owner!(%{"checkouts" => [saved]})
    assert payload!(call_tool("policy_brief", %{"owner" => owner}))["text"] =~ "home repo facts"
  end

  test "dot-dot in a checkout path is taken after the links before it" do
    base = Path.join(System.tmp_dir!(), uniq("dotdot"))
    repo = Path.join([base, "deep", "repo"])
    git_dir!(repo)
    File.write!(Path.join(repo, "AGENTS.md"), "found through the link")
    File.mkdir_p!(Path.join(base, "elsewhere"))
    # base/link -> base/deep/repo/sub; link/.. is base/deep/repo, not base.
    File.mkdir_p!(Path.join(repo, "sub"))
    File.ln_s!(Path.join(repo, "sub"), Path.join(base, "link"))
    on_exit(fn -> File.rm_rf!(base) end)

    owner = owner!(%{"checkouts" => [Path.join([base, "link", ".."])]})

    assert payload!(call_tool("policy_brief", %{"owner" => owner}))["text"] =~
             "found through the link"
  end

  defp owner!(extra \\ %{}) do
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool(
          "owners_create",
          Map.merge(
            %{
              "name" => owner,
              "kind" => "topic",
              "subject" => "cars",
              "persona" => "claude-builder"
            },
            extra
          )
        )
      )

    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> owner, server: Runtime.server()) end)
    owner
  end

  test "concurrent starts alternate, and one key launches one task" do
    tasks = concurrently(4, %{})

    assert tasks |> Enum.frequencies_by(& &1["provider"]) |> Map.values() == [2, 2]

    key = uniq("key")

    ids = concurrently(3, %{"idempotency_key" => key}) |> Enum.map(& &1["task_id"])
    assert length(Enum.uniq(ids)) == 1
  end

  defp concurrently(n, args) do
    tasks =
      1..n
      |> Enum.map(fn _ ->
        Task.async(fn ->
          payload!(call_tool("tasks_start", Map.merge(%{"title" => "t", "prompt" => "x"}, args)))
        end)
      end)
      |> Enum.map(&Task.await(&1, 15_000))
      |> Enum.map(fn %{"ok" => true, "task" => task} -> task end)

    for t <- tasks do
      on_exit(fn -> GenAgentServer.stop_agent(t["agent"], server: Runtime.server()) end)
      settle(t)
    end

    tasks
  end

  test "a persona an owner rule pins is refused when its backend is signed out" do
    claude_signed_in(false)
    owner = owner!()

    %{"ok" => true} =
      payload!(
        call_tool("policy_set", %{
          "name" => "pin-" <> owner,
          "scope" => "owner",
          "scope_id" => owner,
          "kind" => "mechanical",
          "hook" => "task_start",
          "effect" => %{"ordinary" => "persona:claude-builder"},
          "source" => "test"
        })
      )

    assert %{"error" => %{"code" => "unavailable", "message" => message}} =
             payload!(
               call_tool("tasks_start", %{"title" => "t", "prompt" => "x", "owner" => owner})
             )

    assert message =~ "not usable"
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
    git_dir!(dir)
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
    git_dir!(dir)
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
