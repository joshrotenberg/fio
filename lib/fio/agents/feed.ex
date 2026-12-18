defmodule Fio.Agents.Feed do
  @moduledoc """
  Job changes into Activity. Reads gen_agent_server's job change feed every
  `:interval` milliseconds (default 500) and appends one Activity event per
  change: facility `agents`, kind `job_<status>`, subject the agent, ref the
  job id. So a running job shows live on every screen that follows Activity.

  A job cut off by a restart is marked lost by gen_agent_server when it
  recovers the job log; it is never replayed. The feed reads each new run of
  the agent server from that run's first change, so those lost jobs are
  reported once.

  Where the feed is kept: the run (epoch) and the position of the last change
  appended, in `:persistent_term`, so a restart of this process carries on
  where it stopped instead of reporting a run again. A failed read keeps the
  position and tries again on the next tick. If the server no longer holds
  the changes the feed has not read (it keeps the last 256), the feed appends
  one `job_changes_skipped` event and carries on from the newest.
  """

  use GenServer
  require Logger

  alias Fio.Agents.Runtime

  @page 50
  # Pages read in one tick at most, so a backlog cannot hold the process.
  @pages_per_tick 20
  @key {__MODULE__, :position}

  @doc false
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Reads the feed now and returns once its changes are in Activity. For tests."
  @spec sync() :: :ok
  def sync, do: GenServer.call(__MODULE__, :sync, 30_000)

  @impl true
  def init(opts) do
    interval = Keyword.get(opts, :interval, config(:interval, 500))
    {epoch, position} = :persistent_term.get(@key, {nil, nil})
    {:ok, %{epoch: epoch, position: position, interval: interval}, {:continue, :poll}}
  end

  @impl true
  def handle_continue(:poll, s), do: {:noreply, schedule(poll(s))}

  @impl true
  def handle_info(:poll, s), do: {:noreply, schedule(poll(s))}

  @impl true
  def handle_call(:sync, _from, s), do: {:reply, :ok, poll(s, 1_000)}

  defp schedule(s) do
    Process.send_after(self(), :poll, s.interval)
    s
  end

  defp poll(s, pages \\ @pages_per_tick) do
    s |> locate() |> read(pages)
  catch
    # The agent server is busy or restarting: keep the position, try again.
    :exit, reason ->
      Logger.debug("agents feed: #{inspect(reason)}; trying again")
      {epoch, position} = :persistent_term.get(@key, {s.epoch, s.position})
      %{s | epoch: epoch, position: position}
  end

  # Without a position, take the server's current run. A run the feed has
  # not seen is read from its first change.
  defp locate(%{position: nil} = s) do
    case GenAgentServer.job_changes(server: Runtime.server()) do
      %{"cursor" => cursor} -> s |> at_run(cursor) |> save()
      _ -> s
    end
  end

  defp locate(s), do: s

  defp at_run(s, cursor) do
    {epoch, position} = decode(cursor)
    if epoch == s.epoch, do: %{s | position: position}, else: %{s | epoch: epoch, position: 0}
  end

  defp read(%{position: nil} = s, _pages), do: s
  defp read(s, 0), do: s

  defp read(s, pages) do
    case GenAgentServer.job_changes(
           cursor: encode(s.epoch, s.position),
           limit: @page,
           server: Runtime.server()
         ) do
      %{"resync_required" => true, "cursor" => cursor} ->
        s |> resync(cursor) |> save() |> read(pages - 1)

      %{"changes" => changes, "has_more" => more} ->
        s =
          Enum.reduce(changes, s, fn change, acc ->
            report(change)
            step(acc)
          end)

        if more, do: read(s, pages - 1), else: s

      {:error, :invalid_cursor} ->
        Logger.warning("agents feed: cursor refused; taking the current run")
        %{s | position: nil}

      other ->
        Logger.warning("agents feed: #{inspect(other)}; trying again")
        s
    end
  end

  # A new run is read from its start. The same run, fallen behind the
  # server's window: say so once and carry on from the newest.
  defp resync(s, cursor) do
    {epoch, position} = decode(cursor)

    if epoch == s.epoch do
      skipped(position - s.position)
      %{s | position: position}
    else
      %{s | epoch: epoch, position: 0}
    end
  end

  defp step(s), do: save(%{s | position: s.position + 1})

  defp save(s) do
    :persistent_term.put(@key, {s.epoch, s.position})
    s
  end

  defp report(%{"id" => id, "status" => status}) do
    job =
      case GenAgentServer.get_job(id, server: Runtime.server()) do
        {:ok, job} -> job
        _ -> %{}
      end

    agent = job["agent"]

    append(%{
      "facility" => "agents",
      "kind" => "job_" <> status,
      "subject" => agent,
      "ref" => id,
      "summary" => summary(id, agent, status, job)
    })
  end

  defp skipped(count) do
    append(%{
      "facility" => "agents",
      "kind" => "job_changes_skipped",
      "summary" =>
        "#{max(count, 0)} job changes were not shown here: the feed fell behind. " <>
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

  # gen_agent_server's cursor is "<epoch>:<position>", positions counting from
  # 0 at each start of the server. A workaround: see docs/fio2/owners/agents.md.
  defp decode(cursor) do
    [epoch, position] = String.split(cursor, ":")
    {epoch, String.to_integer(position)}
  end

  defp encode(epoch, position), do: epoch <> ":" <> Integer.to_string(position)

  defp config(key, default),
    do:
      Application.get_env(:fio, Fio.Agents, [])
      |> Keyword.get(:feed, [])
      |> Keyword.get(key, default)
end
