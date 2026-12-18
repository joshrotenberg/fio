defmodule Fio.AgentsJobStoreTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  @writer Fio.AgentServer.JobStore.Writer

  # gen_agent_server refuses a job it could not write within 10 s.
  @moduletag timeout: 60_000

  test "a job the store cannot save is refused as unavailable, and nothing runs" do
    name = "store-#{System.unique_integer([:positive])}"

    assert %{"ok" => true} =
             payload!(
               call_tool("agents_agent_start", %{"agent" => name, "persona" => "claude-builder"})
             )

    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)

    assert Process.whereis(@writer), "the node's job store has a writer"
    # Let writes already queued finish first, so the submit is the one held.
    _ = :sys.get_state(Fio.AgentServer.Jobs)
    _ = :sys.get_state(@writer)
    :sys.suspend(@writer)

    result =
      try do
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "x"}))
      after
        :sys.resume(@writer)
      end

    assert %{"error" => %{"code" => "unavailable", "message" => message}} = result

    # Until gen_agent_server takes the store wait out of its Jobs process, a
    # write queued ahead (another test's job settling) can push the submit
    # past the facade's call timeout: then fio reports an unknown outcome.
    if message =~ "outcome is unknown" do
      assert message =~ "agents_job_list"
    else
      assert message =~ "not accepted"
      %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"agent" => name}))
      assert jobs == []
    end
  end

  test "a scheduler that does not answer gives an unknown outcome and keeps the key" do
    name = "stall-#{System.unique_integer([:positive])}"

    assert %{"ok" => true} =
             payload!(
               call_tool("agents_agent_start", %{"agent" => name, "persona" => "claude-builder"})
             )

    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
    jobs = Fio.AgentServer.Jobs
    assert Process.whereis(jobs)
    args = %{"agent" => name, "prompt" => "x", "idempotency_key" => "k-#{name}"}

    :sys.suspend(jobs)

    result =
      try do
        payload!(call_tool("agents_submit", args))
      after
        :sys.resume(jobs)
      end

    assert %{"error" => %{"code" => "unavailable", "message" => message}} = result
    assert message =~ "outcome is unknown"

    # The submit was still queued and went through; a repeat does not start
    # a second job.
    assert %{"error" => %{"code" => "unavailable", "message" => again}} =
             payload!(call_tool("agents_submit", args))

    assert again =~ "still starting"
  end
end
