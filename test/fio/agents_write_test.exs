defmodule Fio.AgentsWriteTest do
  use Fio.MCPCase

  alias Fio.Agents.{Meta, Runtime}

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp start!(args) do
    name = args["agent"] || uniq("w")
    args = Map.put(args, "agent", name)
    assert %{"ok" => true} = payload!(call_tool("agents_agent_start", args))
    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
    name
  end

  describe "personas" do
    test "put, get, delete" do
      name = uniq("p")

      assert %{"ok" => true} =
               payload!(
                 call_tool("agents_persona_put", %{
                   "persona" => name,
                   "backend" => "codex",
                   "description" => "test",
                   "options" => %{"sandbox" => "read_only"}
                 })
               )

      assert %{"persona" => %{"backend" => "codex"}} =
               payload!(call_tool("agents_persona_get", %{"persona" => name}))

      assert %{"ok" => true} = payload!(call_tool("agents_persona_delete", %{"persona" => name}))

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_persona_get", %{"persona" => name}))
    end

    test "an option the backend does not know is invalid_options" do
      assert %{"ok" => false, "error" => %{"code" => "invalid_options"}} =
               payload!(
                 call_tool("agents_persona_put", %{
                   "persona" => uniq("p"),
                   "options" => %{"no_such_option" => true}
                 })
               )
    end

    test "scoped callers cannot write personas" do
      assert %{"error" => %{"code" => "forbidden"}} =
               payload!(
                 call_tool("agents_persona_put", %{"persona" => "x", "options" => %{}},
                   access: :scoped
                 )
               )
    end
  end

  describe "agents" do
    test "agent_start records kind and parent, and agent reads show them" do
      name = start!(%{"persona" => "claude-builder", "parent" => "leader"})

      assert %{"agent" => %{"kind" => "owner", "parent" => "leader"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => name}))

      %{"agents" => agents} = payload!(call_tool("agents_agent_list"))
      assert %{"kind" => "owner"} = Enum.find(agents, &(&1["name"] == name))
    end

    test "agent_update changes kind without restarting, and options with it" do
      name = start!(%{"persona" => "claude-builder"})

      assert %{"ok" => true} =
               payload!(call_tool("agents_agent_update", %{"agent" => name, "kind" => "leader"}))

      assert %{"agent" => %{"kind" => "leader"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => name}))

      assert %{"ok" => true} =
               payload!(
                 call_tool("agents_agent_update", %{
                   "agent" => name,
                   "options" => %{"model" => "m2"}
                 })
               )

      assert %{"agent" => %{"kind" => "leader"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => name}))
    end

    test "starting a name twice is a conflict; agent_stop removes it and its kind" do
      name = start!(%{"persona" => "claude-builder"})

      assert %{"error" => %{"code" => "conflict"}} =
               payload!(call_tool("agents_agent_start", %{"agent" => name}))

      assert %{"ok" => true} = payload!(call_tool("agents_agent_stop", %{"agent" => name}))
      assert Meta.for_agents([name]) == %{}
    end
  end

  describe "jobs" do
    test "submit, then job_wait, keeps the conversation" do
      name = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => first}} =
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "one"}))

      payload!(call_tool("agents_job_wait", %{"job_id" => first, "wait_seconds" => 5}))

      %{"job" => job} =
        payload!(
          call_tool("agents_submit", %{"agent" => name, "prompt" => "two", "wait_seconds" => 5})
        )

      assert job["status"] == "completed"
      assert job["result"]["text"] =~ "two | history=1 | first=one"
    end

    test "run records its agent as a task, and scoped callers can run" do
      %{"job" => job} =
        payload!(
          call_tool(
            "agents_run",
            %{"prompt" => "review it", "persona" => "codex-reviewer", "parent" => "leader"},
            access: :scoped
          )
        )

      assert job["status"] == "completed"
      assert job["result"]["text"] =~ "review it"

      assert %{"kind" => "task", "parent" => "leader"} =
               Meta.for_agents([job["agent"]])[job["agent"]]
    end

    test "scoped run must name a persona" do
      assert %{"error" => %{"code" => "invalid_options"}} =
               payload!(call_tool("agents_run", %{"prompt" => "x"}, access: :scoped))
    end

    test "job_cancel stops a running job" do
      name = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => id}} =
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "slow:2000"}))

      assert %{"ok" => true, "job" => %{"id" => ^id}} =
               payload!(call_tool("agents_job_cancel", %{"job_id" => id}))

      %{"job" => job} =
        payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 5}))

      assert job["status"] in ["cancelled", "interrupted"]
    end

    test "job_changes gives a snapshot and a cursor, then pages" do
      %{"cursor" => cursor} = payload!(call_tool("agents_job_changes"))
      name = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => id}} =
        payload!(
          call_tool("agents_submit", %{"agent" => name, "prompt" => "c", "wait_seconds" => 5})
        )

      %{"changes" => changes} = payload!(call_tool("agents_job_changes", %{"cursor" => cursor}))
      assert Enum.any?(changes, &(&1["id"] == id and &1["status"] == "completed"))

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(call_tool("agents_job_changes", %{"cursor" => "garbage"}))
    end
  end

  describe "idempotency" do
    test "a repeated submit with the same key returns the first job" do
      name = start!(%{"persona" => "claude-builder"})
      key = uniq("k")
      args = %{"agent" => name, "prompt" => "once", "idempotency_key" => key}

      %{"job" => %{"id" => id}} = payload!(call_tool("agents_submit", args))
      %{"job" => %{"id" => ^id}} = payload!(call_tool("agents_submit", args))

      assert %{"error" => %{"code" => "conflict"}} =
               payload!(call_tool("agents_submit", %{args | "prompt" => "other"}))

      {:ok, jobs} = {:ok, GenAgentServer.list_jobs(agent: name, server: Runtime.server())}
      assert length(jobs) == 1
    end

    test "a failed first call frees the key" do
      key = uniq("k")
      args = %{"agent" => "nobody", "prompt" => "x", "idempotency_key" => key}
      assert %{"error" => %{"code" => "not_found"}} = payload!(call_tool("agents_submit", args))
      assert %{"error" => %{"code" => "not_found"}} = payload!(call_tool("agents_submit", args))
    end
  end

  test "agent_message to an agent with no live route is not_delivered" do
    name = start!(%{"persona" => "claude-builder"})

    assert %{"ok" => false, "error" => %{"code" => code}} =
             payload!(call_tool("agents_agent_message", %{"agent" => name, "text" => "hi"}))

    assert code == "not_delivered"
  end
end
