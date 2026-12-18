defmodule Fio.AgentsRequestsPruneTest do
  use Fio.MCPCase

  import Ecto.Query, only: [from: 2]

  alias Fio.Agents.{Requests, Runtime}
  alias Fio.Repo

  defp row(key, result, age_ms) do
    at = DateTime.add(DateTime.utc_now(), -age_ms, :millisecond)
    row = %{key: key, tool: "submit", fingerprint: "f", result: result, inserted_at: at}
    Repo.insert_all(Requests, [row])
  end

  defp keys, do: Repo.all(from r in Requests, select: r.key) |> MapSet.new()

  test "prune deletes stored keys past the TTL and keeps the rest" do
    day = :timer.hours(24)
    row("admin:old", ~s({"job_id":"j1"}), day + 1_000)
    row("admin:new", ~s({"job_id":"j2"}), 1_000)
    row("admin:claim", nil, day + 1_000)

    assert Requests.prune(day) >= 1
    assert MapSet.subset?(MapSet.new(["admin:new", "admin:claim"]), keys())
    refute MapSet.member?(keys(), "admin:old")
  end

  test "a repeat after the key was pruned starts the work again" do
    name = "pr-#{System.unique_integer([:positive])}"

    assert %{"ok" => true} =
             payload!(
               call_tool("agents_agent_start", %{"agent" => name, "persona" => "claude-builder"})
             )

    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
    args = %{"agent" => name, "prompt" => "x", "idempotency_key" => "k-#{name}"}

    %{"job" => %{"id" => first}} = payload!(call_tool("agents_submit", args))
    %{"job" => %{"id" => ^first}} = payload!(call_tool("agents_submit", args))

    Requests.prune(0)
    %{"job" => %{"id" => second}} = payload!(call_tool("agents_submit", args))
    assert second != first
  end

  test "the pruner prunes at start" do
    row("admin:pruner-old", ~s({"job_id":"j3"}), :timer.hours(25))

    pid =
      start_supervised!({Fio.Agents.RequestsPruner, every: 60_000, name: :test_pruner},
        id: :test_pruner
      )

    _ = :sys.get_state(pid)
    refute MapSet.member?(keys(), "admin:pruner-old")
  end
end
