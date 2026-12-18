defmodule Fio.Agents.Feed do
  @moduledoc """
  Job changes into Activity. Reads gen_agent_server's job change feed every
  `:interval` milliseconds (default 500) and appends one Activity event per
  change: facility `agents`, kind `job_<status>`, subject the agent, ref the
  job id. So a running job shows live on every screen that follows Activity.

  A job cut off by a restart is marked lost by gen_agent_server when it
  recovers the job log; it is never replayed. The feed starts from the first
  change of the server's current run, so those lost jobs are reported once,
  with a summary that says so. The same happens when the agent server
  restarts under a running node.
  """

  use GenServer
  require Logger

  alias Fio.Agents.Runtime

  @page 50

  @doc false
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Reads the feed now and returns once its changes are in Activity. For tests."
  @spec sync() :: :ok
  def sync, do: GenServer.call(__MODULE__, :sync)

  @impl true
  def init(opts) do
    interval = Keyword.get(opts, :interval, config(:interval, 500))
    {:ok, %{cursor: nil, interval: interval}, {:continue, :poll}}
  end

  @impl true
  def handle_continue(:poll, s), do: {:noreply, schedule(poll(s))}

  @impl true
  def handle_info(:poll, s), do: {:noreply, schedule(poll(s))}

  @impl true
  def handle_call(:sync, _from, s), do: {:reply, :ok, poll(s)}

  defp schedule(s) do
    Process.send_after(self(), :poll, s.interval)
    s
  end

  defp poll(s) do
    s = if s.cursor, do: s, else: %{s | cursor: first_cursor()}
    if s.cursor, do: drain(s), else: s
  catch
    # The agent server is restarting; try again on the next tick.
    :exit, _ -> %{s | cursor: nil}
  end

  defp drain(s) do
    case GenAgentServer.job_changes(cursor: s.cursor, limit: @page, server: Runtime.server()) do
      %{"resync_required" => true} ->
        # A new run of the agent server: read it from its start.
        %{s | cursor: nil} |> poll()

      %{"changes" => changes, "cursor" => cursor, "has_more" => more} ->
        Enum.each(changes, &report/1)
        s = %{s | cursor: cursor}
        if more, do: drain(s), else: s

      {:error, reason} ->
        Logger.warning("agents feed: #{inspect(reason)}; reading from the start of this run")
        %{s | cursor: nil}
    end
  end

  # gen_agent_server's cursor is "<epoch>:<position>" and positions count from
  # 0 at each start. Rewinding to 0 reads the changes recovery made (lost jobs)
  # before fio subscribed. A workaround: see docs/fio2/owners/agents.md.
  defp first_cursor do
    case GenAgentServer.job_changes(server: Runtime.server()) do
      %{"cursor" => cursor} ->
        [epoch | _] = String.split(cursor, ":")
        epoch <> ":0"

      _ ->
        nil
    end
  end

  defp report(%{"id" => id, "status" => status}) do
    job =
      case GenAgentServer.get_job(id, server: Runtime.server()) do
        {:ok, job} -> job
        _ -> %{}
      end

    agent = job["agent"]

    Fio.Activity.append(%{
      "facility" => "agents",
      "kind" => "job_" <> status,
      "subject" => agent,
      "ref" => id,
      "summary" => summary(id, agent, status, job)
    })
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
