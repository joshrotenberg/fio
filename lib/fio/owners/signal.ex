defmodule Fio.Owners.Signal do
  @moduledoc false
  # One signal per owner, derived and never stored (design.md, Attention;
  # custode's design 007): the first that applies of needs_answer, approval,
  # failing, working, paused, quiet. Budget, stalled and scheduled have no
  # source in fio yet.

  import Ecto.Query, only: [from: 2]

  alias Fio.Owners.Ask
  alias Fio.Repo

  @admin %{"access" => "admin", "principal" => ""}

  @doc "Live inputs, read once for any number of owners."
  def inputs do
    running = running_jobs()

    asking =
      from(a in Ask, order_by: [desc: a.inserted_at], limit: 200, select: {a.owner, a.job_id})
      |> Repo.all()
      |> Enum.filter(fn {_owner, job} -> MapSet.member?(running, job) end)
      |> MapSet.new(fn {owner, _} -> owner end)

    %{
      items: Fio.Attention.open_kinds_by_owner(),
      busy: MapSet.union(asking, working_task_owners())
    }
  end

  @doc "The signal of `owner` (an `Owner` struct) given `inputs/0`."
  def of(owner, %{items: items, busy: busy}) do
    kinds = Map.get(items, owner.name, [])

    cond do
      "ask" in kinds -> "needs_answer"
      "gate" in kinds -> "approval"
      "alert" in kinds -> "failing"
      MapSet.member?(busy, owner.name) -> "working"
      owner.state == "paused" -> "paused"
      true -> "quiet"
    end
  end

  defp running_jobs do
    for status <- ~w(running queued),
        {:ok, %{"jobs" => jobs}} <- [
          Fio.Agents.job_list(%{"status" => status, "limit" => 200, "view" => "summary"}, @admin)
        ],
        job <- jobs,
        into: MapSet.new(),
        do: job["id"]
  end

  defp working_task_owners do
    case Fio.Tasks.list(%{"state" => "working", "limit" => 200}, @admin) do
      {:ok, %{"tasks" => tasks}} -> for t <- tasks, t["owner"], into: MapSet.new(), do: t["owner"]
      _ -> MapSet.new()
    end
  end
end
