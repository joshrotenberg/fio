defmodule Fio.Agents.Feed do
  @moduledoc """
  Job changes into Activity. Subscribes to gen_agent_server's job changes and
  appends one Activity event per change: facility `agents`, kind
  `job_<status>`, subject the agent, ref the job id. So a running job shows
  live on every screen that follows Activity.

  The feed uses only cursors the server returned. The subscription's
  messages form an unbroken chain from its cursor; while the feed's own
  cursor is the chain's last link, each message is reported at once.
  Otherwise (a gap, a restart of this process) the feed reads the change
  feed from its cursor. It also reads every `:interval` milliseconds
  (default 5000) as a fallback, and subscribes again after the agent server
  restarts.

  A new run of the agent server, a feed with no cursor, or a cursor that can
  no longer be read (`resync_required`, `invalid_cursor`) starts from the
  oldest change the server keeps (`from: :oldest`). Those changes are
  reported first; with `complete`, they begin at the run's first change, so
  each job recovered as lost is reported once. Jobs the feed still tracks
  (seen queued or running) are then read once and reported if they settled.

  What this cannot report: when the server no longer keeps the run's first
  change (more than 256 changes since; `complete` false), the changes before
  its oldest. The feed then appends one `job_changes_skipped` event, settles
  the jobs it tracked and tracks the jobs active now; a job that started and
  settled in between is not reported. Nor is a tracked job gen_agent_server
  has since expired.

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
  # Active jobs in the subscription's snapshot (unused: the feed tracks jobs
  # from changes), at the smallest size.
  @snapshot 1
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
     %{
       cursor: cursor,
       tracked: tracked,
       settled: %{},
       replayed: nil,
       chain: nil,
       interval: interval,
       sub: nil,
       retry: nil
     }, {:continue, :poll}}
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
    opts = [from: :oldest, limit: @snapshot, server: Runtime.server()]

    case call_subscribe(opts) do
      {:ok, ref, %{"cursor" => cursor} = reply} ->
        s = %{s | sub: ref, chain: cursor}

        # Within the same run the feed keeps its own cursor; otherwise the
        # run's retained changes, which end at the chain's start.
        if same_run?(s.cursor, cursor), do: s, else: begin_run(s, reply)

      other ->
        Logger.debug("agents feed: subscribe: #{inspect(other)}")
        s
    end
  end

  defp subscribe(s), do: s

  defp call_subscribe(opts) do
    GenAgentServer.subscribe_job_changes(opts)
  catch
    :exit, reason -> {:exit, reason}
  end

  # A replay that fails part way drops the subscription it was for, so no
  # subscription is left behind; the next subscribe starts over.
  defp begin_run(s, reply) do
    start_run(s, reply)
  catch
    kind, reason when kind in [:exit, :error] ->
      Logger.debug("agents feed: replay: #{inspect(reason)}; subscribing again")
      _ = unsubscribe(s.sub)
      {cursor, tracked} = :persistent_term.get(@key, {s.cursor, s.tracked})
      retry(%{s | sub: nil, chain: nil, cursor: cursor, tracked: tracked})
  end

  defp unsubscribe(ref) do
    GenAgentServer.unsubscribe_job_changes(ref, server: Runtime.server())
  catch
    :exit, _ -> :ok
  end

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

  # Without a cursor, start from the oldest change the server keeps.
  defp locate(%{cursor: nil} = s), do: from_oldest(s)

  defp locate(s), do: s

  defp read(%{cursor: nil} = s, _pages), do: s
  defp read(s, 0), do: s

  defp read(s, pages) do
    case GenAgentServer.job_changes(cursor: s.cursor, limit: @page, server: Runtime.server()) do
      %{"resync_required" => true} ->
        s |> from_oldest() |> read(pages - 1)

      %{"changes" => changes, "has_more" => more, "cursor" => cursor} ->
        s = changes |> Enum.reduce(s, &report(&2, &1)) |> Map.put(:cursor, cursor) |> save()
        if more, do: read(s, pages - 1), else: s

      {:error, :invalid_cursor} ->
        Logger.warning("agents feed: cursor refused; reading from the oldest change kept")
        from_oldest(s)

      other ->
        Logger.warning("agents feed: #{inspect(other)}; trying again")
        s
    end
  end

  # A fresh start in the server's current run: its retained changes, paged.
  defp from_oldest(s) do
    case GenAgentServer.job_changes(from: :oldest, limit: @page, server: Runtime.server()) do
      %{"cursor" => _} = page -> s |> start_run(page) |> save()
      _ -> s
    end
  end

  # The run's retained changes are reported first (with "complete", they
  # include the jobs recovered as lost). Jobs still tracked after them are
  # read once: they settled where the feed cannot see. Without "complete",
  # changes went unseen: say so once, and track the jobs active now.
  #
  # Only jobs tracked before the replay and absent from it are settled: the
  # others are on the chain, and their later changes arrive by message or
  # page. A job settled here whose change still comes (the same run) has
  # that one change skipped, so it is not reported twice.
  defp start_run(s, %{"changes" => changes, "cursor" => cursor} = page) do
    before = s.tracked
    s = s |> replay(changes, cursor) |> save()
    s = if page["has_more"], do: more(s), else: s
    seen = MapSet.new(s.replayed)

    s =
      before
      |> Enum.reject(fn {id, _} -> MapSet.member?(seen, id) end)
      |> Enum.reduce(%{s | replayed: nil}, &settle/2)

    s =
      if page["complete"] == true do
        s
      else
        skipped()
        track_active(s)
      end

    save(s)
  end

  defp replay(s, changes, cursor) do
    s = %{s | replayed: s.replayed || []}

    changes
    |> Enum.reduce(s, fn change, acc ->
      acc |> report(change) |> Map.update!(:replayed, &[change["id"] | &1])
    end)
    |> Map.put(:cursor, cursor)
  end

  # The rest of a run's retained changes, before settling.
  defp more(s) do
    case GenAgentServer.job_changes(cursor: s.cursor, limit: @page, server: Runtime.server()) do
      %{"changes" => changes, "has_more" => more, "cursor" => cursor} ->
        s = s |> replay(changes, cursor) |> save()
        if more, do: more(s), else: s

      other ->
        exit({:replay_page, other})
    end
  end

  defp track_active(s) do
    for status <- @active,
        job <-
          GenAgentServer.list_jobs(
            status: status,
            view: :summary,
            limit: 1_000,
            server: Runtime.server()
          ),
        reduce: s do
      acc -> track(acc, job["id"], status)
    end
  end

  defp settle({id, status}, s) do
    case GenAgentServer.get_job(id, server: Runtime.server()) do
      {:ok, %{"status" => ^status}} ->
        track(s, id, status)

      {:ok, %{"status" => now} = job} ->
        s
        |> report(%{"id" => id, "status" => now}, job)
        |> Map.update!(:settled, &Map.put(&1, id, now))

      _ ->
        s
    end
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

  defp report(%{settled: settled} = s, %{"id" => id, "status" => status})
       when is_map_key(settled, id) and :erlang.map_get(id, settled) == status,
       do: %{s | settled: Map.delete(settled, id)}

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
