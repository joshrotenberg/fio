defmodule Fio.AgentsRunnerJobsTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  defp start!(args) do
    name = "rj-#{System.unique_integer([:positive])}"

    assert %{"ok" => true} =
             payload!(
               call_tool(
                 "agents_agent_start",
                 Map.merge(%{"agent" => name, "persona" => "claude-builder"}, args)
               )
             )

    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
    name
  end

  defp job!(agent) do
    %{"job" => %{"id" => id}} =
      payload!(
        call_tool("agents_submit", %{"agent" => agent, "prompt" => "x", "wait_seconds" => 5})
      )

    id
  end

  defp listed(access, view) do
    %{"jobs" => jobs} =
      payload!(call_tool("agents_job_list", %{"view" => view, "limit" => 200}, access: access))

    MapSet.new(jobs, & &1["id"])
  end

  test "the shared scoped token sees jobs only of agents open to runners" do
    open = job!(start!(%{"runner_access" => true}))
    closed = job!(start!(%{}))

    for view <- ~w(full summary) do
      seen = listed(:scoped, view)
      assert open in seen
      refute closed in seen
    end

    assert %{"job" => %{"id" => ^open}} =
             payload!(call_tool("agents_job_get", %{"job_id" => open}, access: :scoped))

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("agents_job_get", %{"job_id" => closed}, access: :scoped))

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("agents_job_cancel", %{"job_id" => closed}, access: :scoped))
  end

  test "a runner keeps seeing its own one-off run after the agent is gone" do
    %{"job" => %{"id" => id, "status" => "completed"}} =
      payload!(
        call_tool(
          "agents_run",
          %{"persona" => "claude-builder", "prompt" => "x", "wait_seconds" => 5},
          access: :scoped
        )
      )

    assert id in listed(:scoped, "full")
    assert id in listed(:scoped, "summary")

    assert %{"job" => %{"id" => ^id}} =
             payload!(call_tool("agents_job_get", %{"job_id" => id}, access: :scoped))
  end

  test "a runner keeps its own submitted job after the agent closes to runners" do
    agent = start!(%{"runner_access" => true})

    %{"job" => %{"id" => own}} =
      payload!(
        call_tool(
          "agents_submit",
          %{"agent" => agent, "prompt" => "x", "wait_seconds" => 5},
          access: :scoped
        )
      )

    admin_job = job!(agent)

    assert %{"ok" => true} =
             payload!(
               call_tool("agents_agent_update", %{"agent" => agent, "runner_access" => false})
             )

    seen = listed(:scoped, "full")
    assert own in seen
    refute admin_job in seen
  end

  test "a runner reads its own failed job as a code, and an admin's job as metadata" do
    agent = start!(%{"runner_access" => true})

    %{"job" => own} =
      payload!(
        call_tool(
          "agents_submit",
          %{"agent" => agent, "prompt" => "fail", "wait_seconds" => 5},
          access: :scoped
        )
      )

    assert own["status"] == "failed"
    assert is_binary(own["error"])
    refute own["error"] =~ "fake_failure"
    assert own["error_info"] == nil

    admin_job = job!(agent)

    %{"job" => seen} =
      payload!(call_tool("agents_job_get", %{"job_id" => admin_job}, access: :scoped))

    refute Map.has_key?(seen, "prompt")
    refute Map.has_key?(seen, "result")
    # The agent was open to runners at submit, so its labels may be read.
    assert Map.has_key?(seen, "labels")
  end
end
