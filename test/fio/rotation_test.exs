defmodule Fio.RotationTest do
  use Fio.MCPCase

  import Ecto.Query

  alias Fio.Activity.Event
  alias Fio.Agents.Runtime
  alias Fio.Context.Keys

  @admin %{"access" => "admin", "principal" => ""}

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp create! do
    name = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => name,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder"
        })
      )

    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> name, server: Runtime.server()) end)
    name
  end

  defp ask(name, prompt, wait) do
    payload!(
      call_tool("owners_ask", %{"name" => name, "prompt" => prompt, "wait_seconds" => wait})
    )
  end

  defp ask!(name, prompt, wait \\ 5) do
    %{"ok" => true} = reply = ask(name, prompt, wait)
    reply
  end

  defp rotate(name, args \\ %{}, opts \\ []) do
    payload!(
      call_tool(
        "owners_rotate",
        Map.merge(%{"name" => name, "note" => "in flight: x"}, args),
        opts
      )
    )
  end

  # The fake backend echoes "<prompt> | history=<n> | first=...".
  defp text(%{"job" => job}), do: settled(job["id"])["result"]["text"]

  defp settled(job_id) do
    wait_until(fn -> job(job_id)["status"] in ~w(completed failed cancelled interrupted lost) end)
    job(job_id)
  end

  defp job(id) do
    {:ok, %{"job" => job}} = Fio.Agents.job_get(%{"job_id" => id}, @admin)
    job
  end

  defp events(kind) do
    Fio.Repo.all(from(e in Event, where: e.kind == ^kind, select: e.summary))
  end

  test "an idle owner rotates at once: epoch up, fresh session, note first, old asks stale" do
    name = create!()
    first = ask!(name, "one")
    assert text(first) =~ "history=0"
    assert text(ask!(name, "two")) =~ "history=1"

    %{"ok" => true, "owner" => %{"epoch" => 2}, "in_flight" => [], "handover" => handover} =
      rotate(name, %{"note" => "open: the PR for X"})

    assert handover["applied_at"]
    assert Enum.any?(events("owner_rotated"), &(&1 =~ "rotated owner #{name} to epoch 2"))

    after_rotation = text(ask!(name, "three"))
    assert after_rotation =~ ~r/Handover note.*open: the PR for X.*## The ask\s+three/s
    assert after_rotation =~ "history=0"
    assert text(ask!(name, "four")) =~ ~r/\Afour \| history=1/

    %{"asks" => asks, "handover" => %{"delivered_at" => delivered}} =
      payload!(call_tool("owners_get", %{"name" => name}))

    assert delivered
    by_job = Map.new(asks, &{&1["job_id"], &1})
    assert %{"epoch" => 1, "stale" => true} = by_job[first["job"]["id"]]
    assert Enum.count(asks, &(&1["stale"] == false)) == 2
  end

  test "an ask in flight blocks a rotate; a forced rotate lets it finish as stale" do
    name = create!()
    ask!(name, "start")
    slow = ask!(name, "slow:1500", 0)

    assert %{"error" => %{"code" => "conflict", "message" => message}} = rotate(name)
    assert message =~ slow["job"]["id"]

    %{"ok" => true, "in_flight" => [job_id], "handover" => %{"applied_at" => nil}} =
      rotate(name, %{"force" => true})

    assert job_id == slow["job"]["id"]

    # The old session still runs: a new ask is refused rather than run in it.
    assert %{"error" => %{"code" => "conflict", "message" => rotating}} = ask(name, "next", 0)
    assert rotating =~ "rotating"

    # The forced rotate cancelled nothing: the slow job completes.
    assert settled(job_id)["status"] == "completed"

    fresh = text(ask!(name, "next"))
    assert fresh =~ "history=0"
    assert fresh =~ "Handover note"

    %{"asks" => asks} = payload!(call_tool("owners_get", %{"name" => name}))
    assert %{"stale" => true} = Enum.find(asks, &(&1["job_id"] == job_id))
  end

  test "the rotation event and broadcast go out after the commit" do
    name = create!()
    :ok = Fio.Activity.subscribe()
    :ok = Fio.Owners.subscribe()
    %{"ok" => true} = rotate(name)

    assert_receive {:activity, %{"kind" => "owner_rotated", "seq" => seq}}
    assert_receive {:owners, %{"kind" => "owner_rotated", "owner" => ^name, "epoch" => 2}}
    assert Fio.Repo.get_by(Event, seq: seq)
  end

  test "the owner's agent may ask for its own rotation with the scoped token" do
    name = create!()
    ask!(name, "start")

    key = Keys.issue("owner", name)
    other = create!()

    assert %{"error" => %{"code" => "forbidden"}} =
             rotate(other, %{"note" => "not yours"}, access: :scoped, context_key: key)

    assert %{"error" => %{"code" => "forbidden"}} =
             rotate(name, %{"note" => "no key"}, access: :scoped)

    %{"ok" => true, "owner" => %{"epoch" => 2}} =
      rotate(name, %{"note" => "context is full"}, access: :scoped, context_key: key)

    assert Enum.any?(events("owner_rotated"), &(&1 =~ "scoped rotated owner #{name}"))
  end

  test "named principals cannot rotate, and only admins read the note back" do
    name = create!()
    ask!(name, "start")

    assert %{"error" => %{"code" => "forbidden"}} =
             rotate(name, %{}, access: {:principal, "owner-a"})

    %{"ok" => true} = rotate(name, %{"note" => "secret plan"})

    assert %{"handover" => %{"note" => nil, "epoch" => 2}} =
             payload!(call_tool("owners_get", %{"name" => name}, access: :scoped))

    assert %{"handover" => %{"note" => "secret plan"}} =
             payload!(call_tool("owners_get", %{"name" => name}))
  end

  test "an agent of the owner's name that the owner did not start is not reset" do
    name = create!()

    %{"ok" => true} =
      payload!(
        call_tool("agents_agent_start", %{
          "agent" => "owner-" <> name,
          "persona" => "claude-builder"
        })
      )

    assert %{"error" => %{"code" => "conflict", "message" => message}} = rotate(name)
    assert message =~ "not started by owner"

    %{"owner" => %{"epoch" => 1}} = payload!(call_tool("owners_get", %{"name" => name}))
  end

  test "a note whose carrying job is cancelled is carried again" do
    name = create!()
    ask!(name, "start")
    %{"ok" => true} = rotate(name, %{"note" => "carry me"})

    slow = ask!(name, "slow:3000", 0)
    {:ok, _} = Fio.Agents.job_cancel(%{"job_id" => slow["job"]["id"]}, @admin)
    wait_until(fn -> job(slow["job"]["id"])["status"] in ~w(cancelled interrupted failed) end)

    assert text(ask!(name, "again")) =~ "carry me"
    assert text(ask!(name, "after")) =~ ~r/\Aafter \|/
  end

  test "instruction rules at session_rotate open the rotated session" do
    rule = %{
      "name" => uniq("on-rotate"),
      "scope" => "node",
      "kind" => "instruction",
      "hook" => "session_rotate",
      "text" => "Read the handover note before anything else.",
      "source" => "test"
    }

    %{"ok" => true} = payload!(call_tool("policy_set", rule))

    on_exit(fn ->
      Fio.Repo.delete_all(from(r in Fio.Policy.Rule, where: r.hook == "session_rotate"))
    end)

    name = create!()
    refute text(ask!(name, "start")) =~ "Read the handover note"
    %{"ok" => true} = rotate(name)
    assert text(ask!(name, "next")) =~ ~r/On rotation \(node\).*Read the handover note/s

    %{"rules" => [_ | _]} =
      payload!(call_tool("policy_check", %{"hook" => "session_rotate", "owner" => name}))
  end

  test "a retired owner cannot rotate" do
    name = create!()
    %{"ok" => true} = payload!(call_tool("owners_retire", %{"name" => name}))
    assert %{"error" => %{"code" => "conflict"}} = rotate(name)
  end

  describe "agents_rotate" do
    defp agent! do
      name = uniq("named")

      %{"ok" => true} =
        payload!(
          call_tool("agents_agent_start", %{"agent" => name, "persona" => "claude-builder"})
        )

      on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
      name
    end

    defp submit!(name, prompt, wait \\ 5) do
      %{"ok" => true, "job" => job} =
        payload!(
          call_tool("agents_submit", %{
            "agent" => name,
            "prompt" => prompt,
            "wait_seconds" => wait
          })
        )

      job
    end

    test "resets the session and opens the next prompt with the note" do
      name = agent!()
      submit!(name, "one")
      assert settled(submit!(name, "two")["id"])["result"]["text"] =~ "history=1"

      %{"ok" => true, "handover" => %{"note" => "carry on with Y"}} =
        payload!(call_tool("agents_rotate", %{"agent" => name, "note" => "carry on with Y"}))

      next = settled(submit!(name, "three")["id"])["result"]["text"]
      assert next =~ ~r/Handover note.*carry on with Y.*## The prompt\s+three/s
      assert next =~ "history=0"
      assert settled(submit!(name, "four")["id"])["result"]["text"] =~ ~r/\Afour \| history=1/
      assert Enum.any?(events("agent_rotated"), &(&1 =~ "rotated agent #{name}"))
    end

    test "is refused for a task's worker" do
      %{"ok" => true, "task" => task} =
        payload!(
          call_tool("tasks_start", %{
            "title" => "t",
            "prompt" => "x",
            "persona" => "claude-builder"
          })
        )

      on_exit(fn -> GenAgentServer.stop_agent(task["agent"], server: Runtime.server()) end)

      assert %{"error" => %{"code" => "conflict", "message" => message}} =
               payload!(call_tool("agents_rotate", %{"agent" => task["agent"], "note" => "n"}))

      assert message =~ "task agent"
    end

    test "is refused while busy and for an owner's agent" do
      name = agent!()
      submit!(name, "slow:1500", 0)
      wait_until(fn -> match?({:ok, %{"state" => "processing"}}, agent_state(name)) end)

      assert %{"error" => %{"code" => "conflict", "message" => busy}} =
               payload!(call_tool("agents_rotate", %{"agent" => name, "note" => "n"}))

      assert busy =~ "busy"

      owner = create!()
      ask!(owner, "start")

      assert %{"error" => %{"code" => "conflict", "message" => held}} =
               payload!(
                 call_tool("agents_rotate", %{"agent" => "owner-" <> owner, "note" => "n"})
               )

      assert held =~ "owners_rotate"
    end
  end

  defp agent_state(name) do
    case GenAgentServer.get_agent(name, server: Runtime.server()) do
      {:ok, agent} -> {:ok, agent}
      other -> other
    end
  end

  test "an owner's note is a Context entry: its next session gets the brief and the note, tasks never" do
    name = create!()
    ask!(name, "one")
    key = Keys.issue("owner", name)

    %{"ok" => true} =
      payload!(
        call_tool("context_put", %{"kind" => "decision", "text" => "we use sqlite"},
          access: :scoped,
          context_key: key
        )
      )

    %{"handover" => handover} = rotate(name, %{"note" => "next: finish the queue"})
    assert handover["note"] == "next: finish the queue"
    assert String.starts_with?(handover["entry_id"], "#{Fio.Node.name()}/context/")

    %{"entry" => entry} = payload!(call_tool("context_get", %{"id" => handover["entry_id"]}))

    assert %{"scope" => "owner", "scope_id" => ^name, "kind" => "note", "handover" => true} =
             entry

    assert entry["text"] == "next: finish the queue"

    # The fresh session: Policy brief, the owner's Context brief, then the note.
    opening = text(ask!(name, "two"))

    assert opening =~
             ~r/What is known.*we use sqlite.*Handover note.*next: finish the queue.*## The ask\s+two/s

    # The brief itself does not repeat the note.
    [known, _] = String.split(opening, "## Handover note", parts: 2)
    refute known =~ "finish the queue"

    # owners_get keeps showing the latest note.
    assert %{"handover" => %{"note" => "next: finish the queue"}} =
             payload!(call_tool("owners_get", %{"name" => name}))

    # A task of the owner gets the decision but never the note.
    %{"task" => task} =
      payload!(
        call_tool("tasks_start", %{
          "title" => "t",
          "prompt" => "go",
          "persona" => "claude-builder",
          "owner" => name
        })
      )

    prompt = settled(task["job"])["result"]["text"]
    assert prompt =~ "we use sqlite"
    refute prompt =~ "finish the queue"

    %{"text" => brief} =
      payload!(call_tool("context_brief", %{"scope" => "owner", "scope_id" => name}))

    refute brief =~ "finish the queue"
  end

  test "a revised note is delivered under its latest author" do
    name = create!()
    ask!(name, "one")
    %{"handover" => handover} = rotate(name, %{"note" => "first draft"})
    key = Keys.issue("owner", name)

    %{"entry" => %{"author" => author}} =
      payload!(
        call_tool(
          "context_put",
          %{"id" => handover["entry_id"], "kind" => "note", "text" => "revised note"},
          access: :scoped,
          context_key: key
        )
      )

    refute author == "admin"
    opening = text(ask!(name, "two"))
    assert opening =~ "Handover note (from the previous session, #{author})"
    assert opening =~ "revised note"
  end

  test "a named agent's note stays in handovers" do
    h = Fio.Handovers.write("agent", "some-agent", nil, "agent note", "admin")
    assert h.entry_id == nil
    assert Fio.Handovers.text(h) == "agent note"
  end
end
