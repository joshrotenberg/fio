defmodule Fio.AgentsWriteTest do
  use Fio.MCPCase

  alias Fio.Agents.{Meta, Requests, Runtime}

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

    test "kind and parent are labels on the agent" do
      name = start!(%{"persona" => "claude-builder", "parent" => "lead-1"})
      {:ok, agent} = GenAgentServer.get_agent(name, server: Runtime.server())
      assert agent["labels"] == %{"fio.kind" => "owner", "fio.parent" => "lead-1"}
      assert Meta.for_agents([name]) == %{}

      assert %{"ok" => true} =
               payload!(call_tool("agents_agent_update", %{"agent" => name, "parent" => nil}))

      {:ok, agent} = GenAgentServer.get_agent(name, server: Runtime.server())
      assert agent["labels"] == %{"fio.kind" => "owner"}
    end

    test "an agent from before labels keeps the kind fio recorded for it" do
      name = uniq("old")

      {:ok, _} =
        GenAgentServer.start_agent(name, persona: "claude-builder", server: Runtime.server())

      on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
      :ok = Meta.put!(name, "leader", "josh")

      assert %{"agent" => %{"kind" => "leader", "parent" => "josh"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => name}))

      # Setting parent alone works, from the recorded kind, and moves to labels.
      assert %{"agent" => %{"kind" => "leader", "parent" => "other"}} =
               payload!(call_tool("agents_agent_update", %{"agent" => name, "parent" => "other"}))

      assert Meta.for_agents([name]) == %{}
    end

    test "a run agent's kind and parent stay in fio's row, so its jobs keep them" do
      %{"job" => %{"id" => id, "agent" => agent}} =
        payload!(
          call_tool("agents_run", %{
            "persona" => "claude-builder",
            "prompt" => "slow:1000",
            "parent" => "p1",
            "wait_seconds" => 0
          })
        )

      # While it runs it carries kind and parent as labels.
      {:ok, live} = GenAgentServer.get_agent(agent, server: Runtime.server())
      assert live["labels"] == %{"fio.kind" => "task", "fio.parent" => "p1"}

      assert agent in Enum.map(
               GenAgentServer.list_agents(
                 labels: %{"fio.parent" => "p1"},
                 server: Runtime.server()
               ),
               & &1["name"]
             )

      assert %{"agent" => %{"kind" => "task", "parent" => "p2"}} =
               payload!(call_tool("agents_agent_update", %{"agent" => agent, "parent" => "p2"}))

      payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 10}))
      %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"parent" => "p2"}))
      assert [%{"id" => ^id, "kind" => "task", "parent" => "p2"}] = jobs
    end

    test "a bad parent on a run, or on a run agent's update, changes nothing" do
      rows = Fio.Repo.aggregate(Meta, :count)
      long = String.duplicate("x", 300)

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_run", %{
                   "persona" => "claude-builder",
                   "prompt" => "x",
                   "parent" => long
                 })
               )

      assert Fio.Repo.aggregate(Meta, :count) == rows

      %{"job" => %{"id" => id, "agent" => agent}} =
        payload!(
          call_tool("agents_run", %{
            "persona" => "claude-builder",
            "prompt" => "slow:1000",
            "parent" => "p1"
          })
        )

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(call_tool("agents_agent_update", %{"agent" => agent, "parent" => long}))

      assert %{^agent => %{"parent" => "p1"}} = Meta.for_agents([agent])

      # Once the run is over its agent is gone: not_found, row unchanged.
      payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 10}))

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(
                 call_tool("agents_agent_update", %{
                   "agent" => agent,
                   "kind" => "task",
                   "parent" => "p3"
                 })
               )

      assert %{^agent => %{"parent" => "p1"}} = Meta.for_agents([agent])
    end

    test "a parent that cannot be a label is invalid_input" do
      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_agent_start", %{
                   "agent" => uniq("bad"),
                   "persona" => "claude-builder",
                   "parent" => String.duplicate("x", 300)
                 })
               )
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

  describe "reads a leader needs" do
    test "persona_list gives each persona its resolved backend and whether it can run" do
      name = uniq("p")

      assert %{"ok" => true} =
               payload!(
                 call_tool("agents_persona_put", %{
                   "persona" => name,
                   "extends" => "codex-reviewer",
                   "options" => %{}
                 })
               )

      on_exit(fn -> GenAgentServer.delete_persona(name, server: Runtime.server()) end)

      %{"personas" => personas} = payload!(call_tool("agents_persona_list"))
      entry = Enum.find(personas, &(&1["name"] == name))
      assert %{"backend" => "codex", "available" => true, "extends" => "codex-reviewer"} = entry
    end

    test "job_wait says plainly when a job is still running" do
      name = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => id}} =
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "slow:3000"}))

      assert %{"done" => false, "message" => "still running after 1s" <> _, "job" => job} =
               payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 1}))

      assert job["status"] == "running"

      assert %{"done" => true, "job" => %{"status" => "completed"}} =
               payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 10}))

      assert %{"done" => true} = payload!(call_tool("agents_job_get", %{"job_id" => id}))
    end

    test "job_list carries kind and parent and filters by parent" do
      parent = uniq("lead")
      mine = start!(%{"persona" => "claude-builder", "parent" => parent})
      other = start!(%{"persona" => "claude-builder"})

      for agent <- [mine, other] do
        payload!(
          call_tool("agents_submit", %{"agent" => agent, "prompt" => "x", "wait_seconds" => 5})
        )
      end

      %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"parent" => parent}))
      assert [%{"agent" => ^mine, "kind" => "owner", "parent" => ^parent}] = jobs

      %{"jobs" => summaries} =
        payload!(call_tool("agents_job_list", %{"parent" => parent, "view" => "summary"}))

      assert [%{"kind" => "owner", "parent" => ^parent}] = summaries

      %{"jobs" => all} = payload!(call_tool("agents_job_list", %{"limit" => 200}))
      assert %{"parent" => nil, "kind" => "owner"} = Enum.find(all, &(&1["agent"] == other))
    end
  end

  describe "lineage" do
    test "a job delegated from a running job records parent, root and depth" do
      lead = start!(%{"persona" => "claude-builder"})
      worker = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => root}} =
        payload!(call_tool("agents_submit", %{"agent" => lead, "prompt" => "slow:1500"}))

      %{"job" => child} =
        payload!(
          call_tool("agents_submit", %{
            "agent" => worker,
            "prompt" => "x",
            "parent_job" => root,
            "wait_seconds" => 5
          })
        )

      assert %{"parent_job" => ^root, "root_job" => ^root, "depth" => 1} = child

      %{"job" => task} =
        payload!(
          call_tool("agents_run", %{
            "persona" => "claude-builder",
            "prompt" => "y",
            "parent_job" => root,
            "wait_seconds" => 5
          })
        )

      assert %{"parent_job" => ^root, "depth" => 1} = task

      %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"agent" => worker}))
      assert [%{"parent_job" => ^root, "root_job" => ^root, "depth" => 1}] = jobs
    end

    test "a finished parent, or a bad one on run, is invalid_input and starts nothing" do
      lead = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => done, "status" => "completed"}} =
        payload!(
          call_tool("agents_submit", %{"agent" => lead, "prompt" => "x", "wait_seconds" => 5})
        )

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_submit", %{
                   "agent" => lead,
                   "prompt" => "y",
                   "parent_job" => done
                 })
               )

      rows = Fio.Repo.aggregate(Meta, :count)

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_run", %{
                   "persona" => "claude-builder",
                   "prompt" => "z",
                   "parent_job" => "job_nope"
                 })
               )

      assert Fio.Repo.aggregate(Meta, :count) == rows
    end

    test "a scoped caller cannot delegate from an admin's job" do
      shared = start!(%{"persona" => "claude-builder", "runner_access" => true})

      %{"job" => %{"id" => admin_job}} =
        payload!(call_tool("agents_submit", %{"agent" => shared, "prompt" => "slow:1500"}))

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool(
                   "agents_submit",
                   %{"agent" => shared, "prompt" => "x", "parent_job" => admin_job},
                   access: :scoped
                 )
               )
    end

    test "a scoped caller sees a lineage link only to a job it can see" do
      private = start!(%{"persona" => "claude-builder"})
      shared = start!(%{"persona" => "claude-builder", "runner_access" => true})

      %{"job" => %{"id" => root}} =
        payload!(call_tool("agents_submit", %{"agent" => private, "prompt" => "slow:1500"}))

      %{"job" => %{"id" => child}} =
        payload!(
          call_tool("agents_submit", %{
            "agent" => shared,
            "prompt" => "x",
            "parent_job" => root,
            "wait_seconds" => 5
          })
        )

      %{"job" => seen} =
        payload!(call_tool("agents_job_get", %{"job_id" => child}, access: :scoped))

      assert seen["depth"] == 1
      refute Map.get(seen, "parent_job")
      refute Map.get(seen, "root_job")

      %{"jobs" => jobs} =
        payload!(call_tool("agents_job_list", %{"agent" => shared}, access: :scoped))

      assert [entry] = jobs
      refute Map.get(entry, "parent_job")
    end

    test "a parent_job that is not running is invalid_input" do
      worker = start!(%{"persona" => "claude-builder"})

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_submit", %{
                   "agent" => worker,
                   "prompt" => "x",
                   "parent_job" => "job_nope"
                 })
               )
    end
  end

  describe "idempotency" do
    test "a repeated submit with the same key returns the first job, read fresh" do
      name = start!(%{"persona" => "claude-builder"})
      key = uniq("k")
      args = %{"agent" => name, "prompt" => "once", "idempotency_key" => key}

      %{"job" => %{"id" => id}} = payload!(call_tool("agents_submit", args))

      # A longer wait is the same request; the repeat reads the job as it is now.
      %{"job" => %{"id" => ^id, "status" => "completed"}} =
        payload!(call_tool("agents_submit", Map.put(args, "wait_seconds", 5)))

      assert %{"error" => %{"code" => "conflict"}} =
               payload!(call_tool("agents_submit", %{args | "prompt" => "other"}))

      assert length(GenAgentServer.list_jobs(agent: name, server: Runtime.server())) == 1
    end

    test "a repeated run with the same key starts one task" do
      args = %{
        "prompt" => "one task",
        "persona" => "codex-reviewer",
        "idempotency_key" => uniq("k")
      }

      %{"job" => %{"id" => id}} = payload!(call_tool("agents_run", args))
      %{"job" => %{"id" => ^id}} = payload!(call_tool("agents_run", args))
    end

    test "a repeated agent_start with the same key returns the agent" do
      name = uniq("w")
      args = %{"agent" => name, "persona" => "claude-builder", "idempotency_key" => uniq("k")}
      on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)

      assert %{"agent" => ^name, "kind" => "owner"} =
               payload!(call_tool("agents_agent_start", args))

      assert %{"agent" => ^name, "kind" => "owner"} =
               payload!(call_tool("agents_agent_start", args))
    end

    test "keys are scoped by access level: a scoped repeat never gets an admin's job" do
      name = start!(%{"persona" => "claude-builder", "runner_access" => true})

      args = %{
        "agent" => name,
        "prompt" => "same",
        "idempotency_key" => uniq("k"),
        "wait_seconds" => 5
      }

      %{"job" => %{"id" => admin_id, "result" => _}} = payload!(call_tool("agents_submit", args))

      %{"job" => %{"id" => scoped_id}} =
        payload!(call_tool("agents_submit", args, access: :scoped))

      assert admin_id != scoped_id
    end

    test "a failed first call frees the key" do
      key = uniq("k")
      args = %{"agent" => "nobody", "prompt" => "x", "idempotency_key" => key}
      assert %{"error" => %{"code" => "not_found"}} = payload!(call_tool("agents_submit", args))
      assert %{"error" => %{"code" => "not_found"}} = payload!(call_tool("agents_submit", args))
    end

    test "a claim cut off before it stored anything is free again once stale" do
      name = start!(%{"persona" => "claude-builder"})
      key = uniq("k")
      args = %{"agent" => name, "prompt" => "after crash", "idempotency_key" => key}

      claim = fn at ->
        Fio.Repo.insert_all(
          Requests,
          [
            %{
              key: "admin:" <> key,
              tool: "submit",
              fingerprint: Requests.fingerprint("submit", args),
              result: nil,
              inserted_at: at
            }
          ],
          on_conflict: :replace_all,
          conflict_target: :key
        )
      end

      # A fresh claim is still starting.
      claim.(DateTime.utc_now())
      assert %{"error" => %{"code" => "unavailable"}} = payload!(call_tool("agents_submit", args))

      # An old one was cut off.
      claim.(DateTime.add(DateTime.utc_now(), -600))
      assert %{"ok" => true, "job" => %{"id" => _}} = payload!(call_tool("agents_submit", args))
    end
  end

  describe "errors" do
    test "a scoped run with a sensitive option is invalid_options without detail" do
      assert %{"error" => %{"code" => "invalid_options", "message" => message}} =
               payload!(
                 call_tool(
                   "agents_run",
                   %{
                     "prompt" => "x",
                     "persona" => "codex-reviewer",
                     "options" => %{"sandbox" => "workspace_write"}
                   },
                   access: :scoped
                 )
               )

      refute message =~ "workspace_write"
    end

    test "agent_update refuses parent alone on an agent fio has no kind for" do
      name = uniq("raw")

      {:ok, ^name} =
        GenAgentServer.start_agent(name, persona: "claude-builder", server: Runtime.server())

      on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(
                 call_tool("agents_agent_update", %{"agent" => name, "parent" => "leader"})
               )

      assert %{"agent" => %{"kind" => "task", "parent" => "leader"}} =
               payload!(
                 call_tool("agents_agent_update", %{
                   "agent" => name,
                   "kind" => "task",
                   "parent" => "leader"
                 })
               )
    end

    test "scoped callers cannot cancel a job they cannot see" do
      name = start!(%{"persona" => "claude-builder"})

      %{"job" => %{"id" => id}} =
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "slow:500"}))

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_job_cancel", %{"job_id" => id}, access: :scoped))
    end
  end

  test "agent_message to an agent with no live route is not_delivered" do
    name = start!(%{"persona" => "claude-builder"})

    assert %{"ok" => false, "error" => %{"code" => code}} =
             payload!(call_tool("agents_agent_message", %{"agent" => name, "text" => "hi"}))

    assert code == "not_delivered"
  end
end
