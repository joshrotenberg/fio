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
    :sys.suspend(@writer)

    result =
      try do
        payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "x"}))
      after
        :sys.resume(@writer)
      end

    assert %{"error" => %{"code" => "unavailable", "message" => message}} = result
    assert message =~ "not accepted"

    # Refused jobs never run or come back.
    %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"agent" => name}))
    assert jobs == []
  end
end
