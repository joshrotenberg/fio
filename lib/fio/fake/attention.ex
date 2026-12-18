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
    case open(id) do
      {:ok, %{"kind" => "ask"} = ask} ->
        if answer in (ask["options"] || []),
          do: close(ask, %{"state" => "answered", "answer" => answer}),
          else: {:error, :invalid_input, "not one of the options"}

      {:ok, _gate} ->
        {:error, :invalid_input, "#{id} is a gate; approve or reject it"}

      error ->
        error
    end
  end

  @doc "`attention_approve`: approve a Gate."
  @spec approve(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def approve(%{"id" => id}), do: decide(id, "approved")

  @doc "`attention_reject`: reject a Gate."
  @spec reject(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def reject(%{"id" => id}), do: decide(id, "rejected")

  @doc "`attention_dismiss`: close an item without answering it."
  @spec dismiss(map()) :: {:ok, map()} | {:error, atom(), String.t()}
  def dismiss(%{"id" => id}) do
    with {:ok, item} <- open(id), do: close(item, %{"state" => "dismissed"})
  end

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
    case open(id) do
      {:ok, %{"kind" => "gate"} = gate} -> close(gate, %{"state" => state, "decided_by" => "you"})
      {:ok, _ask} -> {:error, :invalid_input, "#{id} is a question; answer it"}
      error -> error
    end
  end

  defp open(id) do
    case Fake.find(Store.get(:attention), id) do
      {:ok, %{"state" => "open"} = item} -> {:ok, item}
      {:ok, _closed} -> {:error, :invalid_input, "#{id} is already closed"}
      error -> error
    end
  end

  defp close(item, changes) do
    closed = Map.merge(item, changes)

    Store.update(:attention, fn items ->
      Enum.map(items, &if(&1["id"] == item["id"], do: closed, else: &1))
    end)

    Fake.broadcast(:attention, %{"change" => closed["state"], "id" => closed["id"]})
    {:ok, closed}
  end
end
