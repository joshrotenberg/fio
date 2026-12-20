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
  `Fio.Facility.Call`), except calls to Activity's own read tools, so a
  reader's cursor can reach the end.

  `activity_changes` follows the same contract as `context_changes`.
  Events older than the retention (`config :fio, Fio.Activity,
  retention_ms:`, default 30 days) are pruned; the highest pruned seq is
  stored, so an older cursor gets `resync_required`. `activity_now` reads
  live state, not the log.

  Every event's text is redacted before it is stored: credentials in URLs
  and key-like tokens never reach the log.
  """

  use Fio.Facility,
    name: "activity",
    description: "What is happening now, as one ordered stream.",
    errors: [:resync_required]

  import Ecto.Query, only: [from: 2]

  alias Fio.Activity.Event
  alias Fio.Context.{Keys, Mirror}
  alias Fio.Repo

  @max_tail 200
  @max_page 500
  @default_retention :timer.hours(24 * 30)
  @prune_every :timer.minutes(1)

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

  tool(:changes,
    description:
      "Without a cursor: the latest events (at most #{@max_page}) and a cursor. With one: " <>
        "every event after it, once and in order, a page at a time, and the next cursor. " <>
        "A cursor older than retention gets resync_required: read again without one.",
    access: [:admin],
    annotations: %{"readOnlyHint" => true},
    input: %{
      "cursor" => %{"type" => "string", "description" => "From an earlier call."},
      "limit" => %{
        "type" => "integer",
        "minimum" => 1,
        "maximum" => @max_page,
        "description" => "Events per page (default 100, at most #{@max_page})."
      }
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "cursor" => %{"type" => "string"},
        "snapshot" => %{"type" => "array", "items" => @event_schema},
        "events" => %{"type" => "array", "items" => @event_schema}
      },
      "required" => ["cursor"]
    }
  )

  tool(:now,
    description:
      "What is running this moment, from live state rather than the log: queued and " <>
        "running jobs, working tasks, owners with an ask in flight, and whether the context " <>
        "mirror is syncing.",
    access: [:admin],
    annotations: %{"readOnlyHint" => true},
    input: %{},
    output: %{
      "type" => "object",
      "properties" => %{
        "jobs" => %{"type" => "array"},
        "tasks" => %{"type" => "array"},
        "owners" => %{"type" => "array"},
        "mirror" => %{"type" => "object"}
      },
      "required" => ["jobs", "tasks", "owners", "mirror"]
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
    attrs =
      Map.new(attrs, fn {k, v} ->
        k = to_string(k)
        {k, if(k in ~w(summary subject ref), do: v |> redact() |> clip(), else: v)}
      end)

    maybe_prune()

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

  @doc "The tool `activity_changes`: a snapshot and cursor, or every event after a cursor."
  @spec changes(map()) :: Fio.Facility.result()
  def changes(%{"cursor" => cursor} = args) do
    limit = page_limit(args)

    # The watermark and the page are read in one transaction (one SQLite
    # snapshot), so a prune between the two cannot skip events.
    Repo.transaction(fn ->
      with {:ok, after_seq} <- parse_cursor(cursor),
           :ok <- in_range(after_seq),
           :ok <- fresh(after_seq) do
        events =
          from(e in Event, where: e.seq > ^after_seq, order_by: e.seq, limit: ^limit)
          |> Repo.all()

        last = events |> List.last() |> then(&(&1 && &1.seq)) || after_seq
        %{"cursor" => Integer.to_string(last), "events" => Enum.map(events, &Event.to_data/1)}
      else
        error -> Repo.rollback(error)
      end
    end)
    |> case do
      {:ok, page} -> {:ok, page}
      {:error, error} -> error
    end
  end

  def changes(args) do
    limit = page_limit(args)

    events =
      from(e in Event, order_by: [desc: e.seq], limit: ^limit)
      |> Repo.all()
      |> Enum.reverse()

    # The cursor is the newest event in the snapshot (or the pruned mark), so
    # a later append is delivered as a change.
    cursor =
      case List.last(events) do
        nil -> pruned_through()
        e -> e.seq
      end

    {:ok,
     %{"cursor" => Integer.to_string(cursor), "snapshot" => Enum.map(events, &Event.to_data/1)}}
  end

  @doc "The tool `activity_now`: what is running, from live state."
  @spec now(map()) :: Fio.Facility.result()
  def now(_args) do
    jobs = live_jobs()
    running = MapSet.new(jobs, & &1["id"])

    {:ok,
     %{
       "jobs" => jobs,
       "tasks" => working_tasks(),
       "owners" => Fio.Owners.asking(running),
       "mirror" => %{
         "configured" => Mirror.enabled?(),
         "syncing" => Mirror.syncing?()
       }
     }}
  end

  @admin %{"access" => "admin", "principal" => ""}

  defp live_jobs do
    for status <- ~w(running queued),
        {:ok, %{"jobs" => jobs}} <- [
          Fio.Agents.job_list(%{"status" => status, "limit" => 50, "view" => "summary"}, @admin)
        ],
        job <- jobs,
        do: Map.take(job, ~w(id status agent kind parent backend))
  end

  defp working_tasks do
    case Fio.Tasks.list(%{"state" => "working", "limit" => 50}, @admin) do
      {:ok, %{"tasks" => tasks}} -> Enum.map(tasks, &Map.take(&1, ~w(id title owner at)))
      _ -> []
    end
  end

  # -- retention

  @doc false
  # Deletes events older than the retention, never the newest one (so the
  # next seq keeps counting up), and records the highest seq it removed.
  def prune do
    cutoff = DateTime.add(DateTime.utc_now(), -retention(), :millisecond)
    newest = Repo.one(from(e in Event, select: max(e.seq))) || 0
    old = from(e in Event, where: e.at < ^cutoff and e.seq < ^newest)

    case Repo.one(from(e in old, select: max(e.seq))) do
      nil ->
        :ok

      seq ->
        Repo.transaction(fn ->
          Repo.delete_all(old)

          Repo.query!(
            "INSERT INTO activity_feed (id, pruned_through) VALUES (1, ?) " <>
              "ON CONFLICT (id) DO UPDATE SET pruned_through = max(pruned_through, excluded.pruned_through)",
            [seq]
          )
        end)

        :ok
    end
  end

  defp maybe_prune do
    now = System.monotonic_time(:millisecond)
    last = :persistent_term.get({__MODULE__, :pruned_at}, nil)

    if last == nil or now - last >= @prune_every do
      :persistent_term.put({__MODULE__, :pruned_at}, now)
      prune()
    end
  end

  defp retention,
    do: Application.get_env(:fio, __MODULE__, [])[:retention_ms] || @default_retention

  defp fresh(after_seq) do
    if after_seq < pruned_through(),
      do:
        {:error, :resync_required,
         "the cursor is older than Activity keeps; read again without one"},
      else: :ok
  end

  defp pruned_through do
    case Repo.query!("SELECT pruned_through FROM activity_feed WHERE id = 1") do
      %{rows: [[n]]} -> n
      _ -> 0
    end
  end

  defp page_limit(args) do
    case args["limit"] do
      n when is_integer(n) -> n |> max(1) |> min(@max_page)
      n when is_float(n) -> n |> trunc() |> max(1) |> min(@max_page)
      _ -> 100
    end
  end

  # A cursor past the newest event was never handed out.
  defp in_range(after_seq) do
    newest = Repo.one(from(e in Event, select: max(e.seq))) || 0

    if after_seq <= max(newest, pruned_through()),
      do: :ok,
      else: {:error, :invalid_input, "cursor #{after_seq} is past the newest event"}
  end

  defp parse_cursor(cursor) do
    case Integer.parse(to_string(cursor)) do
      {n, ""} when n >= 0 -> {:ok, n}
      _ -> {:error, :invalid_input, "cursor must come from an earlier activity_changes"}
    end
  end

  # -- redaction

  @doc """
  Text with credentials in URLs (`scheme://user:secret@host`) and key-like
  tokens (context keys `fck_...`, bearer tokens) replaced by `[redacted]`.
  """
  @spec redact(term()) :: term()
  def redact(text) when is_binary(text) do
    text
    |> then(&Regex.replace(~r{([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s@]+@}, &1, "\\1[redacted]@"))
    |> then(&Regex.replace(Keys.pattern(), &1, "[redacted]"))
    |> then(&Regex.replace(~r/fck_[A-Za-z0-9_-]{8,}/, &1, "[redacted]"))
    |> then(&Regex.replace(~r/\b(Bearer)\s+[A-Za-z0-9._~+\/=-]+/i, &1, "\\1 [redacted]"))
  end

  def redact(other), do: other

  # Clipped only after redaction, so a cut cannot split a secret out of the
  # pattern that finds it.
  defp clip(text) when is_binary(text), do: String.slice(text, 0, 500)
  defp clip(other), do: other

  defp describe(changeset) do
    changeset
    |> Ecto.Changeset.traverse_errors(fn {msg, _} -> msg end)
    |> Enum.map_join("; ", fn {field, msgs} -> "#{field} #{Enum.join(msgs, ", ")}" end)
  end
end
