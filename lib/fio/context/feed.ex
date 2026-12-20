defmodule Fio.Context.Feed do
  @moduledoc false
  # The change feed behind context_changes: one row per write, kept for the
  # retention period. The highest pruned seq is stored, so a cursor from
  # before it is refused (resync_required) also after a restart.

  import Ecto.Query, only: [from: 2]

  alias Fio.Context.{Change, Entry}
  alias Fio.Repo

  @default_retention :timer.hours(24 * 7)

  def read(%{"cursor" => cursor} = args, readable?, _snapshot) do
    with {:ok, after_seq} <- parse(cursor),
         :ok <- fresh(after_seq) do
      limit = args["limit"] || 100

      rows =
        from(c in Change, where: c.seq > ^after_seq, order_by: c.seq, limit: ^limit)
        |> Repo.all()

      entries = rows |> Enum.map(& &1.entry_id) |> Enum.uniq() |> entries()
      last = rows |> List.last() |> then(&(&1 && &1.seq)) || after_seq

      changes =
        for c <- rows, e = entries[c.entry_id], e && readable?.(e) do
          %{"seq" => c.seq, "revision" => c.revision, "entry" => Entry.to_data(e)}
        end

      {:ok, %{"cursor" => Integer.to_string(last), "changes" => changes}}
    end
  end

  def read(_args, readable?, snapshot) do
    # The cursor is read first, so a write after it is delivered as a change.
    cursor = Repo.one(from(c in Change, select: max(c.seq))) || pruned_through()
    entries = snapshot.() |> Repo.all() |> Enum.filter(readable?) |> Enum.map(&Entry.to_data/1)
    {:ok, %{"cursor" => Integer.to_string(cursor), "snapshot" => entries}}
  end

  @doc false
  def prune do
    cutoff = DateTime.add(DateTime.utc_now(), -retention(), :millisecond)
    old = from(c in Change, where: c.at < ^cutoff)

    case Repo.one(from(c in old, select: max(c.seq))) do
      nil ->
        :ok

      seq ->
        Repo.transaction(fn ->
          Repo.delete_all(old)

          Repo.query!(
            "INSERT INTO context_feed (id, pruned_through) VALUES (1, ?) " <>
              "ON CONFLICT (id) DO UPDATE SET pruned_through = max(pruned_through, excluded.pruned_through)",
            [seq]
          )
        end)

        :ok
    end
  end

  defp fresh(after_seq) do
    if after_seq < pruned_through(),
      do:
        {:error, :resync_required,
         "the cursor is older than the feed keeps; read again without one"},
      else: :ok
  end

  defp pruned_through do
    case Repo.query!("SELECT pruned_through FROM context_feed WHERE id = 1") do
      %{rows: [[n]]} -> n
      _ -> 0
    end
  end

  defp parse(cursor) do
    case Integer.parse(cursor) do
      {n, ""} when n >= 0 -> {:ok, n}
      _ -> {:error, :invalid_input, "cursor is not one context_changes returned"}
    end
  end

  defp entries(ids),
    do: from(e in Entry, where: e.id in ^ids) |> Repo.all() |> Map.new(&{&1.id, &1})

  defp retention,
    do: Application.get_env(:fio, Fio.Context, [])[:retention_ms] || @default_retention
end
