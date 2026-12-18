defmodule Fio.AgentsPrincipalsTest do
  use Fio.MCPCase

  alias Fio.Agents.Runtime

  # owner-a (config/test.exs) reaches runner_access agents labelled
  # fio.parent = owner-a, and may run claude-builder.
  @owner {:principal, "owner-a"}

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp start!(args) do
    name = uniq("pr")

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

  defp names(access) do
    %{"agents" => agents} = payload!(call_tool("agents_agent_list", %{}, access: access))
    Enum.map(agents, & &1["name"])
  end

  test "a principal reaches only the agents its scope selects" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})
    other = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-b"})
    closed = start!(%{"kind" => "task", "parent" => "owner-a"})

    seen = names(@owner)
    assert mine in seen
    refute other in seen
    refute closed in seen

    # The shared scoped token is unchanged: every runner_access agent.
    assert other in names(:scoped)

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("agents_agent_get", %{"agent" => other}, access: @owner))
  end

  test "a principal submits only to its agents and sees only jobs it may read" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})
    other = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-b"})

    %{"job" => %{"id" => own, "prompt" => "hello"}} =
      payload!(
        call_tool(
          "agents_submit",
          %{"agent" => mine, "prompt" => "hello", "wait_seconds" => 5},
          access: @owner
        )
      )

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(
               call_tool("agents_submit", %{"agent" => other, "prompt" => "x"}, access: @owner)
             )

    %{"job" => %{"id" => theirs}} =
      payload!(
        call_tool(
          "agents_submit",
          %{"agent" => other, "prompt" => "y", "wait_seconds" => 5},
          access: :scoped
        )
      )

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("agents_job_get", %{"job_id" => theirs}, access: @owner))

    %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{}, access: @owner))
    ids = Enum.map(jobs, & &1["id"])
    assert own in ids
    refute theirs in ids

    # A job of its agent that someone else started: metadata only.
    %{"job" => %{"id" => admin_job}} =
      payload!(
        call_tool("agents_submit", %{"agent" => mine, "prompt" => "secret", "wait_seconds" => 5})
      )

    %{"job" => seen} =
      payload!(call_tool("agents_job_get", %{"job_id" => admin_job}, access: @owner))

    refute Map.has_key?(seen, "prompt")
  end

  test "a principal runs only its personas" do
    %{"job" => %{"id" => id, "prompt" => "go"}} =
      payload!(
        call_tool(
          "agents_run",
          %{"persona" => "claude-builder", "prompt" => "go", "wait_seconds" => 5},
          access: @owner
        )
      )

    %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{}, access: @owner))
    assert id in Enum.map(jobs, & &1["id"])

    %{"personas" => personas} = payload!(call_tool("agents_persona_list", %{}, access: @owner))
    assert Enum.map(personas, & &1["name"]) == ["claude-builder"]

    assert %{"ok" => false} =
             payload!(
               call_tool(
                 "agents_run",
                 %{"persona" => "codex-reviewer", "prompt" => "go"},
                 access: @owner
               )
             )
  end

  test "tools that are not scope-aware upstream are forbidden to a principal" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("agents_monitor", %{}, access: @owner))

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(
               call_tool("agents_agent_message", %{"agent" => mine, "text" => "hi"},
                 access: @owner
               )
             )
  end

  test "idempotency keys are per principal" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})
    args = %{"agent" => mine, "prompt" => "once", "idempotency_key" => uniq("k")}

    %{"job" => %{"id" => a}} = payload!(call_tool("agents_submit", args, access: @owner))
    %{"job" => %{"id" => ^a}} = payload!(call_tool("agents_submit", args, access: @owner))
    %{"job" => %{"id" => b}} = payload!(call_tool("agents_submit", args, access: :scoped))
    assert a != b
  end

  test "the shared scoped token sees a principal's jobs as metadata and cannot delegate from them" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})

    %{"job" => %{"id" => id}} =
      payload!(
        call_tool("agents_submit", %{"agent" => mine, "prompt" => "slow:1500"}, access: @owner)
      )

    %{"job" => seen} = payload!(call_tool("agents_job_get", %{"job_id" => id}, access: :scoped))
    refute Map.has_key?(seen, "prompt")

    assert %{"error" => %{"code" => "invalid_input"}} =
             payload!(
               call_tool(
                 "agents_submit",
                 %{"agent" => mine, "prompt" => "x", "parent_job" => id},
                 access: :scoped
               )
             )
  end

  test "a principal cannot delegate from an admin's job on its agent" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})

    %{"job" => %{"id" => admin_job}} =
      payload!(call_tool("agents_submit", %{"agent" => mine, "prompt" => "slow:1500"}))

    assert %{"error" => %{"code" => "invalid_input"}} =
             payload!(
               call_tool(
                 "agents_submit",
                 %{"agent" => mine, "prompt" => "x", "parent_job" => admin_job},
                 access: @owner
               )
             )
  end

  test "the activity record names the principal" do
    payload!(call_tool("agents_agent_list", %{}, access: @owner))

    {:ok, %{"events" => events}} = Fio.Activity.tail(%{"limit" => 20})
    assert Enum.any?(events, &(&1["summary"] =~ "agents_agent_list by scoped owner-a"))
  end

  test "job kind and parent follow gen_agent_server's label visibility" do
    mine = start!(%{"runner_access" => true, "kind" => "task", "parent" => "owner-a"})

    %{"job" => %{"id" => own}} =
      payload!(
        call_tool("agents_submit", %{"agent" => mine, "prompt" => "x", "wait_seconds" => 5},
          access: @owner
        )
      )

    %{"job" => %{"id" => admin_job}} =
      payload!(
        call_tool("agents_submit", %{"agent" => mine, "prompt" => "y", "wait_seconds" => 5})
      )

    %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"agent" => mine}, access: @owner))
    by_id = Map.new(jobs, &{&1["id"], &1})

    # Its own job: labels visible. An admin's job on its agent: not.
    assert %{"kind" => "task", "parent" => "owner-a"} = by_id[own]
    assert %{"kind" => nil, "parent" => nil} = by_id[admin_job]

    %{"job" => seen} = payload!(call_tool("agents_job_get", %{"job_id" => own}, access: @owner))
    assert seen["labels"]["fio.parent"] == "owner-a"

    # The shared scoped token: the agent had runner_access, so labels show.
    %{"jobs" => jobs} =
      payload!(call_tool("agents_job_list", %{"agent" => mine}, access: :scoped))

    assert Enum.all?(jobs, &(&1["kind"] == "task"))
  end
end
