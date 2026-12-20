defmodule Fio.TasksTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries == 0 -> flunk("condition never held")
      true -> Process.sleep(50) && wait_until(fun, tries - 1)
    end
  end

  defp start!(args \\ %{}, opts \\ []) do
    %{"ok" => true, "task" => task} =
      payload!(
        call_tool(
          "tasks_start",
          Map.merge(
            %{"title" => "a task", "prompt" => "x", "persona" => "claude-builder"},
            args
          ),
          opts
        )
      )

    on_exit(fn -> GenAgentServer.stop_agent(task["agent"], server: Runtime.server()) end)
    task
  end

  defp job(id) do
    {:ok, job} = GenAgentServer.get_job(id, server: Runtime.server())
    job
  end

  # The key fio put in the worker's prompt.
  defp report_key(task) do
    [_, key] = Regex.run(~r/report_key "([^"]+)"/, job(task["job"])["prompt"])
    key
  end

  defp settled(task) do
    wait_until(fn ->
      job(task["job"])["status"] in ~w(completed failed cancelled)
    end)
  end

  test "start records who started it, the provider and fio's labels" do
    task = start!(%{"tags" => ["chore"]})

    assert task["state"] == "working"
    assert task["started_by"] == "admin"
    assert task["owner"] == nil
    assert task["provider"] == "claude"
    assert task["id"] == Fio.Node.id("task", task["task_id"])
    assert job(task["job"])["labels"] == %{"fio.kind" => "task", "fio.parent" => "leader"}

    # Connected to this node's MCP endpoint with the runner token.
    {:ok, agent} = GenAgentServer.get_agent(task["agent"], server: Runtime.server())
    assert is_binary(agent["options"]["mcp_config"])
    assert "mcp__fio" in agent["options"]["allowed_tools"]
    assert "Edit(./**)" in agent["options"]["allowed_tools"]
    config = agent["options"]["mcp_config"] |> File.read!() |> JSON.decode!()

    assert config["mcpServers"]["fio"]["headers"]["Authorization"] ==
             "Bearer " <> Fio.MCP.state().tokens.runner

    assert %{"task" => %{"task_id" => id}} =
             payload!(call_tool("tasks_get", %{"task_id" => task["id"]}))

    assert id == task["task_id"]
  end

  test "an owner's session starts a task for its owner with the scoped token" do
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder"
        })
      )

    # The owner's launched agent can reach fio with the scoped token.
    %{"ok" => true} = payload!(call_tool("owners_ask", %{"name" => owner, "prompt" => "x"}))
    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> owner, server: Runtime.server()) end)
    {:ok, agent} = GenAgentServer.get_agent("owner-" <> owner, server: Runtime.server())

    config = agent["options"]["mcp_config"] |> File.read!() |> JSON.decode!()

    assert config["mcpServers"]["fio"]["headers"]["Authorization"] ==
             "Bearer " <> Fio.MCP.state().tokens.scoped

    task = start!(%{"owner" => owner, "tags" => ["asked_by:x"]}, access: :scoped)
    assert task["started_by"] == "scoped"
    assert task["owner"] == owner
    assert job(task["job"])["labels"]["fio.parent"] == owner

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(
               call_tool("tasks_start", %{
                 "title" => "t",
                 "prompt" => "x",
                 "persona" => "claude-builder",
                 "owner" => "nobody-here"
               })
             )
  end

  test "a worker reports needs_input on its own task only, and a message resumes it" do
    task = start!()
    other = start!()
    settled(task)
    key = report_key(task)

    report = %{"task_id" => task["task_id"], "state" => "needs_input", "question" => "which?"}

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("tasks_update", report, access: :runner))

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(
               call_tool("tasks_update", Map.put(report, "report_key", report_key(other)),
                 access: :runner
               )
             )

    # The name gen_agent_server's prompt gives the worker works too.
    assert %{"task" => %{"state" => "needs_input", "question" => "which?"}} =
             payload!(
               call_tool("task_update", Map.put(report, "report_key", key), access: :runner)
             )

    %{"tasks" => waiting} = payload!(call_tool("tasks_list", %{"state" => "needs_input"}))
    assert task["task_id"] in Enum.map(waiting, & &1["task_id"])

    # fio restarts between the question and the answer.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)

    wait_until(fn ->
      match?({:ok, _}, GenAgentServer.get_agent(task["agent"], server: Runtime.server()))
    end)

    %{"route" => "prompt", "job_id" => next} =
      payload!(call_tool("tasks_message", %{"task_id" => task["task_id"], "text" => "the first"}))

    assert job(next)["agent"] == task["agent"]

    # The answer cleared the question and the same conversation continued.
    %{"task" => resumed} = payload!(call_tool("tasks_get", %{"task_id" => task["task_id"]}))
    assert resumed["question"] == nil
    assert resumed["state"] != "needs_input"
  end

  test "stop, close and changes" do
    task = start!()
    %{"cursor" => cursor, "snapshot" => _} = payload!(call_tool("tasks_changes", %{}))

    assert %{"task" => %{"state" => "stopped"}} =
             payload!(call_tool("tasks_stop", %{"task_id" => task["task_id"]}))

    assert %{"task" => %{"state" => "done", "outcome" => "done"}} =
             payload!(
               call_tool("tasks_close", %{"task_id" => task["task_id"], "outcome" => "done"})
             )

    assert %{"error" => %{"code" => "closed"}} =
             payload!(call_tool("tasks_stop", %{"task_id" => task["task_id"]}))

    %{"events" => events} = payload!(call_tool("tasks_changes", %{"cursor" => cursor}))
    assert Enum.any?(events, &(&1["task_id"] == task["task_id"]))
  end

  test "a repeat with the same idempotency key returns the first task" do
    key = uniq("key")
    first = start!(%{"idempotency_key" => key})
    again = start!(%{"idempotency_key" => key})
    assert again["task_id"] == first["task_id"]
    assert report_key(again) == report_key(first)
  end

  test "unknown tasks are not_found" do
    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("tasks_get", %{"task_id" => "task_nope"}))
  end
end
