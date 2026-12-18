defmodule Fio.Fake.Tasks do
  @moduledoc """
  Stand-in for `Fio.Tasks` (stage two): `list/1` is `tasks_list`. Records are
  Task as in design.md. `push/1` adds or replaces a task and broadcasts.
  """

  alias Fio.Fake
  alias Fio.Fake.{Attention, Store}

  @doc "Subscribes to `{:tasks, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Fake.subscribe("tasks")

  @doc "`tasks_list`: tasks, most recently changed first; `state` filters."
  @spec list(map()) :: {:ok, map()}
  def list(args) do
    tasks =
      Store.get(:tasks)
      |> Enum.filter(&(args["state"] in [nil, &1["state"]]))
      |> Enum.sort_by(& &1["at"], :desc)

    {:ok, %{"tasks" => tasks}}
  end

  @doc """
  Adds a task, or replaces the one with the same id, and broadcasts. A task
  that arrives in `needs_input` with a `question` raises an Ask, as design.md
  says ("shows up in Attention without any other step").
  """
  @spec push(map()) :: {:ok, map()}
  def push(task) do
    task = Map.merge(%{"id" => Store.id("task"), "at" => Store.ago(0)}, task)

    Store.update(:tasks, fn tasks ->
      [task | Enum.reject(tasks, &(&1["id"] == task["id"]))]
    end)

    Fake.broadcast(:tasks, %{"change" => "updated", "id" => task["id"]})

    if task["state"] == "needs_input" and is_binary(task["question"]) do
      Attention.push(%{
        "kind" => "ask",
        "from" => task["owner"] || task["started_by"] || "a task",
        "question" => task["question"],
        "options" => task["options"] || ["Yes", "No"]
      })
    end

    {:ok, task}
  end
end
