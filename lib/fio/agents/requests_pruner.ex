defmodule Fio.Agents.RequestsPruner do
  @moduledoc false
  # Prunes old idempotency keys (Fio.Agents.Requests.prune/0) at start and
  # then every `requests: [prune_every_ms:]` (default one hour). A failed
  # prune is logged and tried again next time.
  use GenServer
  require Logger

  alias Fio.Agents.Requests

  def start_link(opts),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  @impl true
  def init(opts) do
    # At least every second, so a zero or negative setting cannot spin.
    every = max(Keyword.get(opts, :every, config(:prune_every_ms, :timer.hours(1))), 1_000)
    {:ok, %{every: every}, {:continue, :prune}}
  end

  @impl true
  def handle_continue(:prune, s), do: {:noreply, prune(s)}

  @impl true
  def handle_info(:prune, s), do: {:noreply, prune(s)}

  defp prune(s) do
    count = Requests.prune()
    if count > 0, do: Logger.info("agents: pruned #{count} idempotency keys")
    schedule(s)
  rescue
    e ->
      Logger.warning("agents: pruning idempotency keys failed: #{Exception.message(e)}")
      schedule(s)
  end

  defp schedule(s) do
    Process.send_after(self(), :prune, s.every)
    s
  end

  defp config(key, default),
    do:
      Application.get_env(:fio, Fio.Agents, [])
      |> Keyword.get(:requests, [])
      |> Keyword.get(key, default)
end
