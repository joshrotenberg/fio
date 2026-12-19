defmodule Fio.Agents.Feed do
  @moduledoc """
  Job changes into Activity. Subscribes to gen_agent_server's job changes and
  appends one Activity event per change: facility `agents`, kind
  `job_<status>`, subject the agent, ref the job id. So a running job shows
  live on every screen that follows Activity.

  The feed uses only cursors the server returned. The subscription's
  messages form an unbroken chain from its snapshot cursor; while the feed's
  own cursor is the chain's last link, each message is reported at once.
  Otherwise (a gap, a restart of this process or of the agent server) the
  feed reads the change feed from its cursor. It also reads every
  `:interval` milliseconds (default 5000) as a fallback, and subscribes
  again after the agent server restarts.

  When its cursor can no longer be read (`resync_required` or
  `invalid_cursor`: the agent server restarted, or the feed fell behind the
  256 changes the server keeps), the feed takes the fresh snapshot and reads
  each job it was tracking (seen queued or running). A job that settled
  meanwhile is reported with its status, so a job cut off by a restart,
  which gen_agent_server marks lost and never replays, is reported once.
  Falling behind within one run of the server also appends one
  `job_changes_skipped` event. What this cannot report: a job the feed never
  tracked (it started and settled unseen, or was past the 50 active jobs a
  snapshot lists), and a tracked job gen_agent_server has since expired.

  Where the feed is kept: its cursor and tracked jobs, in `:persistent_term`,
  so a restart of this process carries on where it stopped instead of
  reporting changes again. A failed read keeps them and tries again.
  """

  use GenServer
  require Logger

  alias Fio.Agents.Runtime

  @page 50
  # Pages read in one tick at most, so a backlog cannot hold the process.
  @pages_per_tick 20
  # Active jobs taken from a snapshot.
  @snapshot 50
  @active ~w(queued running)
  @key {__MODULE__, :state}

  @doc false
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Reads the feed now and returns once its changes are in Activity. For tests."
  @spec sync() :: :ok
  def sync, do: GenServer.call(__MODULE__, :sync, 30_000)

  @impl true
  def init(opts) do
    interval = Keyword.get(opts, :interval, config(:interval, 5_000))
    {cursor, tracked} = :persistent_term.get(@key, {nil, %{}})

    {:ok,
     %{cursor: cursor, tracked: tracked, chain: nil, interval: interval, sub: nil, retry: nil},
     {:continue, :poll}}
  end

  @impl true
  def handle_continue(:poll, s), do: {:noreply, s |> subscribe() |> poll() |> schedule()}

  @impl true
  def handle_info(:poll, s), do: {:noreply, s |> subscribe() |> poll() |> schedule()}

  def handle_info(:resubscribe, s) do
    s = subscribe(%{s | retry: nil})
    s = if s.sub == nil, do: retry(s), else: s
    {:noreply, poll(s)}
  end

  def handle_info({:job_change, ref, change}, %{sub: ref} = s), do: {:noreply, changed(s, change)}
  def handle_info({:job_change, _stale, _change}, s), do: {:noreply, s}

  # The agent server's jobs process went away: subscribe again once it is back.
  def handle_info({:DOWN, ref, :process, _pid, _reason}, %{sub: ref} = s),
    do: {:noreply, retry(%{s | sub: nil, chain: nil})}

  def handle_info({:DOWN, _ref, :process, _pid, _reason}, s), do: {:noreply, s}

  @impl true
  def handle_call(:sync, _from, s), do: {:reply, :ok, s |> subscribe() |> poll(1_000)}

  # The subscription's snapshot cursor starts the chain. A feed with no
  # cursor yet starts there too, tracking the snapshot's active jobs; so does
  # a feed whose cursor is from an earlier run of the server, after settling
  # what it tracked.
  defp subscribe(%{sub: nil} = s) do
    case GenAgentServer.subscribe_job_changes(limit: @snapshot, server: Runtime.server()) do
      {:ok, ref, %{"cursor" => cursor} = snap} ->
        s = %{s | sub: ref, chain: cursor}

        cond do
          s.cursor == nil -> s |> take_snapshot(snap) |> save()
          not same_run?(s.cursor, cursor) -> s |> resync(snap) |> save()
          true -> s
        end

      other ->
        Logger.debug("agents feed: subscribe: #{inspect(other)}")
        s
    end
  catch
    :exit, reason ->
      Logger.debug("agents feed: subscribe: #{inspect(reason)}")
      s
  end

  defp subscribe(s), do: s

  # One pending resubscribe at most, however often the server goes down.
  defp retry(%{retry: nil} = s),
    do: %{s | retry: Process.send_after(self(), :resubscribe, 500)}

  defp retry(s), do: s

  # The change after the chain's last link: reported at once when the feed's
  # cursor is that link, skipped when the feed already read past it, and
  # otherwise read from the feed's cursor.
  defp changed(s, %{"cursor" => cursor} = change) do
    link = s.chain
    s = %{s | chain: cursor}

    cond do
      s.cursor != nil and s.cursor == link -> report_now(s, change, cursor)
      read_past?(s.cursor, cursor) -> s
      true -> poll(s)
    end
  end

  # A failed read keeps the cursor; the next gap catches it up. The job
  # table can vanish under a read while the server restarts (an error, not
  # an exit).
  defp report_now(s, change, cursor) do
    s |> report(change) |> Map.put(:cursor, cursor) |> save()
  catch
    :exit, _ -> s
    :error, _ -> s
  end

  defp schedule(s) do
    Process.send_after(self(), :poll, s.interval)
    s
  end

  defp poll(s, pages \\ @pages_per_tick) do
    s |> locate() |> read(pages)
  catch
    # The agent server is busy or restarting: keep the cursor, try again.
    kind, reason when kind in [:exit, :error] ->
      Logger.debug("agents feed: #{inspect(reason)}; trying again")
      {cursor, tracked} = :persistent_term.get(@key, {s.cursor, s.tracked})
      %{s | cursor: cursor, tracked: tracked}
  end

  # Without a cursor, start from the server's current snapshot.
  defp locate(%{cursor: nil} = s) do
    case snapshot() do
      %{"cursor" => _} = snap -> s |> take_snapshot(snap) |> save()
      _ -> s
    end
  end

  defp locate(s), do: s

  defp read(%{cursor: nil} = s, _pages), do: s
  defp read(s, 0), do: s

  defp read(s, pages) do
    case GenAgentServer.job_changes(cursor: s.cursor, limit: @page, server: Runtime.server()) do
      %{"resync_required" => true} = snap ->
        s |> resync(snap) |> save() |> read(pages - 1)

      %{"changes" => changes, "has_more" => more, "cursor" => cursor} ->
        s = changes |> Enum.reduce(s, &report(&2, &1)) |> Map.put(:cursor, cursor) |> save()
        if more, do: read(s, pages - 1), else: s

      {:error, :invalid_cursor} ->
        Logger.warning("agents feed: cursor refused; taking a fresh snapshot")

        case snapshot() do
          %{"cursor" => _} = snap -> s |> resync(snap) |> save()
          _ -> s
        end

      other ->
        Logger.warning("agents feed: #{inspect(other)}; trying again")
        s
    end
  end

  defp snapshot, do: GenAgentServer.job_changes(limit: @snapshot, server: Runtime.server())

  # The cursor cannot be read on: settle what the feed was tracking by
  # reading each job, then go on from the snapshot. Within the same run of
  # the server, changes went unseen: say so once.
  defp resync(s, %{"cursor" => cursor} = snap) do
    if same_run?(s.cursor, cursor), do: skipped()

    s.tracked
    |> Enum.reduce(%{s | tracked: %{}}, &settle/2)
    |> take_snapshot(snap)
  end

  defp settle({id, status}, s) do
    case GenAgentServer.get_job(id, server: Runtime.server()) do
      {:ok, %{"status" => ^status}} -> track(s, id, status)
      {:ok, %{"status" => now} = job} -> report(s, %{"id" => id, "status" => now}, job)
      _ -> s
    end
  end

  defp take_snapshot(s, %{"cursor" => cursor} = snap) do
    (get_in(snap, ["snapshot", "active_jobs"]) || [])
    |> Enum.reject(&Map.has_key?(s.tracked, &1["id"]))
    |> Enum.reduce(%{s | cursor: cursor}, &track(&2, &1["id"], &1["status"]))
  end

  defp track(s, id, status) when status in @active,
    do: %{s | tracked: Map.put(s.tracked, id, status)}

  defp track(s, id, _status), do: %{s | tracked: Map.delete(s.tracked, id)}

  defp save(s) do
    :persistent_term.put(@key, {s.cursor, s.tracked})
    s
  end

  # The documented cursor is "<epoch>:<position>", ordered by position within
  # an epoch. The feed compares cursors; it never builds one.
  defp read_past?(mine, cursor) do
    case {split(mine), split(cursor)} do
      {{epoch, a}, {epoch, b}} -> b <= a
      _ -> false
    end
  end

  defp same_run?(mine, cursor), do: match?({{e, _}, {e, _}}, {split(mine), split(cursor)})

  defp split(cursor) when is_binary(cursor) do
    with [epoch, position] <- String.split(cursor, ":"),
         {n, ""} <- Integer.parse(position) do
      {epoch, n}
    else
      _ -> nil
    end
  end

  defp split(_cursor), do: nil

  defp report(s, %{"id" => id} = change) do
    job =
      case GenAgentServer.get_job(id, server: Runtime.server()) do
        {:ok, job} -> job
        _ -> %{}
      end

    report(s, change, job)
  end

  defp report(s, %{"id" => id, "status" => status}, job) do
    agent = job["agent"]

    append(%{
      "facility" => "agents",
      "kind" => "job_" <> status,
      "subject" => agent,
      "ref" => id,
      "summary" => summary(id, agent, status, job)
    })

    track(s, id, status)
  end

  defp skipped do
    append(%{
      "facility" => "agents",
      "kind" => "job_changes_skipped",
      "summary" =>
        "some job changes were not shown here: the feed fell behind. " <>
          "agents_job_list has every job"
    })
  end

  defp append(event) do
    case Fio.Activity.append(event) do
      {:ok, _} ->
        :ok

      {:error, _, message} ->
        Logger.warning("agents feed: activity refused #{event["kind"]}: #{message}")
    end
  end

  defp summary(id, agent, "lost", _job),
    do:
      "job #{id} on #{agent || "an agent"} was cut off by a restart: lost, not replayed. " <>
        "Inspect its working directory before resubmitting"

  defp summary(id, agent, "failed", job),
    do: "job #{id} on #{agent || "an agent"} failed" <> code(job)

  defp summary(id, agent, status, _job), do: "job #{id} on #{agent || "an agent"}: #{status}"

  defp code(%{"error" => e}) when is_binary(e) and e != "", do: " (#{e})"
  defp code(_), do: ""

  defp config(key, default),
    do:
      Application.get_env(:fio, Fio.Agents, [])
      |> Keyword.get(:feed, [])
      |> Keyword.get(key, default)
end
