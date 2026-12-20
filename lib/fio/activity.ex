defmodule Fio.Activity do
  @moduledoc """
  The Activity facility: what is happening, as one ordered, append-only
  stream. See "Activity" in `docs/fio2/design.md`.

  Record: Event `{seq, at, node, facility, kind, subject, summary, ref}`.

  Every write in fio appends here, and every append is broadcast on
  `Fio.PubSub` (topic `topic/0`) as `{:activity, event}`, so screens follow
  it and never poll. Call `append/1` after the work it describes has
  committed, not inside a transaction: the broadcast goes out at once and a
  rollback cannot take it back. Readers that keep a bounded view should
  treat a broadcast as "something changed" and re-read in `seq` order, as
  `FioWeb.ActivityLive` does, since broadcasts from concurrent appends can
  arrive out of order. Every MCP tool call appends one `tool_call` event (see
  `Fio.Facility.Call`). Package A ships `append/1` and `activity_tail`;
  `activity_changes` and `activity_now` come with stage two.
  """

  use Fio.Facility,
    name: "activity",
    description: "What is happening now, as one ordered stream.",
    errors: []

  import Ecto.Query, only: [from: 2]

  alias Fio.Activity.Event
  alias Fio.Repo

  @max_tail 200

  @event_schema %{
    "type" => "object",
    "properties" => %{
      "seq" => %{"type" => "integer"},
      "at" => %{"type" => "string"},
      "node" => %{"type" => "string"},
      "facility" => %{"type" => "string"},
      "kind" => %{"type" => "string"},
      "subject" => %{"type" => ["string", "null"]},
      "summary" => %{"type" => "string"},
      "ref" => %{"type" => ["string", "null"]}
    },
    "required" => ["seq", "at", "node", "facility", "kind", "subject", "summary", "ref"]
  }

  tool(:tail,
    description:
      "The most recent activity events, oldest first. Each is " <>
        "{seq, at, node, facility, kind, subject, summary, ref}.",
    access: [:admin],
    annotations: %{"readOnlyHint" => true},
    input: %{
      "limit" => %{
        "type" => "integer",
        "minimum" => 1,
        "maximum" => @max_tail,
        "description" => "How many events (default 50, at most #{@max_tail})."
      },
      "facility" => %{"type" => "string", "description" => "Only events from this facility."}
    },
    output: %{
      "type" => "object",
      "properties" => %{"events" => %{"type" => "array", "items" => @event_schema}},
      "required" => ["events"]
    }
  )

  @doc "The PubSub topic every append is broadcast on."
  @spec topic() :: String.t()
  def topic, do: "activity"

  @doc "Subscribes the calling process to appends: `{:activity, event}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Phoenix.PubSub.subscribe(Fio.PubSub, topic())

  @doc """
  Appends an event and broadcasts it. Takes and returns plain data: `facility`,
  `kind` and `summary` are required, `subject` and `ref` optional. The event
  is in the database before this returns.
  """
  @spec append(map()) :: {:ok, map()} | {:error, :invalid_input, String.t()}
  def append(attrs) when is_map(attrs) do
    with {:ok, data} <- record(attrs) do
      publish(data)
      {:ok, data}
    end
  end

  @doc """
  Inserts an event without announcing it, for a caller inside a transaction:
  it calls `publish/1` once the transaction commits, so nothing announces an
  event that a rollback removes.
  """
  @spec record(map()) :: Fio.Facility.result()
  def record(attrs) when is_map(attrs) do
    attrs = Map.new(attrs, fn {k, v} -> {to_string(k), v} end)

    changeset =
      Event.changeset(
        %Event{},
        Map.merge(attrs, %{"node" => Fio.Node.name(), "at" => DateTime.utc_now()})
      )

    case Repo.insert(changeset) do
      {:ok, event} ->
        {:ok, Event.to_data(event)}

      {:error, changeset} ->
        {:error, :invalid_input, describe(changeset)}
    end
  end

  @doc "Announces an event `record/1` inserted."
  @spec publish(map()) :: :ok
  def publish(data), do: Phoenix.PubSub.broadcast(Fio.PubSub, topic(), {:activity, data})

  @doc "The tool `activity_tail`: the latest events, oldest first."
  @spec tail(map()) :: Fio.Facility.result()
  def tail(args) do
    limit = min(Map.get(args, "limit", 50), @max_tail)
    query = from(e in Event, order_by: [desc: e.seq], limit: ^limit)

    query =
      case args["facility"] do
        nil -> query
        facility -> from(e in query, where: e.facility == ^facility)
      end

    events = query |> Repo.all() |> Enum.reverse() |> Enum.map(&Event.to_data/1)
    {:ok, %{"events" => events}}
  end

  defp describe(changeset) do
    changeset
    |> Ecto.Changeset.traverse_errors(fn {msg, _} -> msg end)
    |> Enum.map_join("; ", fn {field, msgs} -> "#{field} #{Enum.join(msgs, ", ")}" end)
  end
end
