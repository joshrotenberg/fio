defmodule Fio.AgentsTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  @starter ~w(claude-builder claude-reviewer codex-builder codex-reviewer)
  @read_tools ~w(agents_persona_list agents_persona_get agents_agent_list agents_agent_get
                 agents_job_get agents_job_wait agents_job_list agents_monitor)

  defp server, do: [server: Runtime.server()]

  defp start_agent!(opts \\ []) do
    name = "t-#{System.unique_integer([:positive])}"

    {:ok, ^name} =
      GenAgentServer.start_agent(name, [persona: "claude-builder"] ++ opts ++ server())

    on_exit(fn -> GenAgentServer.stop_agent(name, server()) end)
    name
  end

  describe "tools/list" do
    test "admin and scoped see the read tools, runner sees none" do
      for access <- [:admin, :scoped] do
        names = access |> list_tools() |> Enum.map(& &1["name"])
        assert Enum.all?(@read_tools, &(&1 in names)), "#{access}: #{inspect(names)}"
      end

      assert "agents_usage" in (list_tools(:admin) |> Enum.map(& &1["name"]))
      refute "agents_usage" in (list_tools(:scoped) |> Enum.map(& &1["name"]))
      refute :runner |> list_tools() |> Enum.any?(&String.starts_with?(&1["name"], "agents_"))
    end
  end

  describe "personas" do
    test "the starter personas come from config" do
      %{"ok" => true, "personas" => personas} = payload!(call_tool("agents_persona_list"))
      by_name = Map.new(personas, &{&1["name"], &1})

      for name <- @starter, do: assert(Map.has_key?(by_name, name))
      assert by_name["codex-reviewer"]["backend"] == "codex"
      assert by_name["claude-builder"]["backend"] == "claude"
    end

    test "persona_get shows options to admin and redacts sensitive ones for scoped" do
      args = %{"persona" => "claude-reviewer"}

      assert %{"ok" => true, "persona" => %{"options" => %{"permission_mode" => "plan"}}} =
               payload!(call_tool("agents_persona_get", args))

      assert %{"persona" => %{"options" => %{"permission_mode" => "[redacted]"}}} =
               payload!(call_tool("agents_persona_get", args, access: :scoped))
    end

    test "an unknown persona is not_found" do
      assert %{"ok" => false, "error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_persona_get", %{"persona" => "nope"}))
    end
  end

  describe "agents" do
    test "agent_get and agent_list show a named agent to admin" do
      name = start_agent!()

      assert %{"ok" => true, "agent" => %{"persona" => "claude-builder"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => name}))

      %{"agents" => agents} = payload!(call_tool("agents_agent_list"))
      assert Enum.any?(agents, &(&1["name"] == name))
    end

    test "scoped callers reach only agents open to runner access" do
      closed = start_agent!()
      open = start_agent!(runner_access: true)

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_agent_get", %{"agent" => closed}, access: :scoped))

      assert %{"ok" => true} =
               payload!(call_tool("agents_agent_get", %{"agent" => open}, access: :scoped))

      %{"agents" => agents} = payload!(call_tool("agents_agent_list", %{}, access: :scoped))
      names = Enum.map(agents, & &1["name"])
      assert open in names
      refute closed in names
    end
  end

  describe "jobs" do
    test "job_wait returns the finished job with its result" do
      name = start_agent!()
      {:ok, id} = GenAgentServer.submit(name, "hello", server())

      assert %{"ok" => true, "job" => job} =
               payload!(call_tool("agents_job_wait", %{"job_id" => id, "wait_seconds" => 5}))

      assert job["status"] == "completed"
      assert job["result"]["text"] =~ "hello | history=0"

      assert %{"job" => %{"status" => "completed"} = summary} =
               payload!(call_tool("agents_job_get", %{"job_id" => id, "view" => "summary"}))

      refute Map.has_key?(summary, "result")

      # The agent keeps its conversation across turns.
      {:ok, second} = GenAgentServer.submit(name, "again", server())

      assert %{"job" => %{"result" => %{"text" => text}}} =
               payload!(call_tool("agents_job_wait", %{"job_id" => second, "wait_seconds" => 5}))

      assert text =~ "again | history=1 | first=hello"
    end

    test "scoped callers see only metadata of a job an admin created" do
      name = start_agent!(runner_access: true)
      {:ok, id} = GenAgentServer.submit(name, "secret prompt", server())
      {:ok, _} = GenAgentServer.await(id, 5_000, server())

      %{"ok" => true, "job" => job} =
        payload!(call_tool("agents_job_get", %{"job_id" => id}, access: :scoped))

      assert job["status"] == "completed"
      refute Map.has_key?(job, "result")
      refute Map.has_key?(job, "prompt")

      %{"jobs" => [entry | _]} =
        payload!(call_tool("agents_job_list", %{"agent" => name}, access: :scoped))

      assert entry["id"] == id
      refute Map.has_key?(entry, "prompt")
    end

    test "scoped callers cannot see jobs of an agent closed to runners" do
      name = start_agent!()
      {:ok, id} = GenAgentServer.submit(name, "closed work", server())
      {:ok, _} = GenAgentServer.await(id, 5_000, server())

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_job_get", %{"job_id" => id}, access: :scoped))

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_job_wait", %{"job_id" => id}, access: :scoped))

      for view <- ["full", "summary"] do
        %{"jobs" => jobs} =
          payload!(call_tool("agents_job_list", %{"view" => view}, access: :scoped))

        refute Enum.any?(jobs, &(&1["id"] == id))
      end
    end

    test "job_list filters by agent, and an unknown job is not_found" do
      name = start_agent!()
      {:ok, id} = GenAgentServer.submit(name, "one", server())
      {:ok, _} = GenAgentServer.await(id, 5_000, server())

      assert %{"jobs" => [%{"id" => ^id, "prompt" => _}]} =
               payload!(call_tool("agents_job_list", %{"agent" => name}))

      assert %{"jobs" => [%{"id" => ^id}]} =
               payload!(call_tool("agents_job_list", %{"agent" => name, "view" => "summary"}))

      assert %{"error" => %{"code" => "not_found"}} =
               payload!(call_tool("agents_job_get", %{"job_id" => "job_nope"}))
    end
  end

  describe "monitor and usage" do
    test "monitor answers for admin and scoped, usage for admin only" do
      for access <- [:admin, :scoped] do
        assert %{"ok" => true} = payload!(call_tool("agents_monitor", %{}, access: access))
      end

      assert %{"ok" => true, "total" => _} = payload!(call_tool("agents_usage"))

      assert %{"error" => %{"code" => "forbidden"}} =
               payload!(call_tool("agents_usage", %{}, access: :scoped))
    end

    test "monitor refuses a limit out of range at the schema" do
      assert %{"ok" => false, "error" => %{"code" => "invalid_input"}} =
               payload!(call_tool("agents_monitor", %{"limit" => 99}))
    end

    test "integer arguments sent as 1.0 work" do
      assert %{"ok" => true} = payload!(call_tool("agents_monitor", %{"limit" => 2.0}))
      assert %{"ok" => true} = payload!(call_tool("agents_job_list", %{"limit" => 1.0}))
    end
  end

  test "agent state and the job log live in the node's data directory" do
    name = start_agent!()
    {:ok, id} = GenAgentServer.submit(name, "persist", server())
    {:ok, _} = GenAgentServer.await(id, 5_000, server())

    %{state: state, jobs: jobs} = Runtime.paths()
    assert File.read!(state) =~ name
    # The job log is written asynchronously.
    assert eventually(fn -> File.exists?(jobs) and File.read!(jobs) =~ id end)
  end

  defp eventually(fun, tries \\ 50) do
    cond do
      fun.() -> true
      tries == 0 -> false
      true -> Process.sleep(20) && eventually(fun, tries - 1)
    end
  end
end
