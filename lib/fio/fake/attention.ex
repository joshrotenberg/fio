defmodule Fio.Fake.Attention do
  @moduledoc """
  Stand-in for `Fio.Attention` (stage two), behind the design's function
  names: `list/1` is `attention_list`, `answer/1` is `attention_answer`,
  `approve/1`, `reject/1` and `dismiss/1` likewise. Records are Ask and Gate
  as in design.md. `push/1` adds a record and broadcasts, for demos and
  tests; the real facility's equivalent is `attention_ask`.
  """

  alias Fio.Fake
  alias Fio.Fake.Store

  @doc "Subscribes to `{:attention, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Fake.subscribe("attention")

  @doc "`attention_list`: open items, questions before approvals, oldest first."
  @spec list(map()) :: {:ok, map()}
  def list(_args) do
    items =
      Store.get(:attention)
      |> Enum.filter(&(&1["state"] == "open"))
      |> Enum.sort_by(&{kind_rank(&1["kind"]), &1["at"]})

    {:ok, %{"items" => items}}
  end

  defp kind_rank("ask"), do: 0
  defp kind_rank(_gate), do: 1

  @doc "`attention_answer`: answer an Ask with one of its options."
  @spec answer(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def answer(%{"id" => id, "answer" => answer}) do
    close(id, fn
      %{"kind" => "ask"} = ask ->
        if answer in (ask["options"] || []),
          do: {:ok, %{"state" => "answered", "answer" => answer}},
          else: {:error, :invalid_input, "not one of the options"}

      _gate ->
        {:error, :invalid_input, "#{id} is a gate; approve or reject it"}
    end)
  end

  @doc "`attention_approve`: approve a Gate."
  @spec approve(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def approve(%{"id" => id}), do: decide(id, "approved")

  @doc "`attention_reject`: reject a Gate."
  @spec reject(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def reject(%{"id" => id}), do: decide(id, "rejected")

  @doc "`attention_dismiss`: close an item without answering it."
  @spec dismiss(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def dismiss(%{"id" => id}), do: close(id, fn _item -> {:ok, %{"state" => "dismissed"}} end)

  @doc "Adds an open Ask or Gate and broadcasts it. Fills `id`, `state` and `at`."
  @spec push(map()) :: {:ok, map()}
  def push(item) do
    kind = item["kind"] || "ask"

    item =
      Map.merge(
        %{"id" => Store.id(kind), "kind" => kind, "state" => "open", "at" => Store.ago(0)},
        item
      )

    Store.update(:attention, &(&1 ++ [item]))
    Fake.broadcast(:attention, %{"change" => "raised", "id" => item["id"]})
    {:ok, item}
  end

  defp decide(id, state) do
    close(id, fn
      %{"kind" => "gate"} -> {:ok, %{"state" => state, "decided_by" => "you"}}
      _ask -> {:error, :invalid_input, "#{id} is a question; answer it"}
    end)
  end

  # Checks the item is open and applies `changes_for.(item)` in one store
  # step, then broadcasts. Two decisions on one item: the second fails.
  defp close(id, changes_for) do
    result = Store.get_and_update(:attention, &apply_close(&1, id, changes_for))

    with {:ok, closed} <- result do
      Fake.broadcast(:attention, %{"change" => closed["state"], "id" => id})
      {:ok, closed}
    end
  end

  defp apply_close(items, id, changes_for) do
    with {:ok, item} <- Fake.find(items, id),
         :ok <- ensure_open(item),
         {:ok, changes} <- changes_for.(item) do
      closed = Map.merge(item, changes)
      {{:ok, closed}, Enum.map(items, &if(&1["id"] == id, do: closed, else: &1))}
    else
      error -> {error, items}
    end
  end

  defp ensure_open(%{"state" => "open"}), do: :ok
  defp ensure_open(item), do: {:error, :invalid_input, "#{item["id"]} is already closed"}
end
