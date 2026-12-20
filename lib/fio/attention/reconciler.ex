defmodule Fio.Attention.Reconciler do
  @moduledoc false
  # Runs `Fio.Attention.Feeds.reconcile/0` at boot and every `:interval`
  # milliseconds (default 60 000), so task items follow tasks that changed
  # while fio was down or without passing through fio.

  use GenServer

  alias Fio.Attention.Feeds

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Reconciles now and returns when done. For tests."
  def run, do: GenServer.call(__MODULE__, :run, 30_000)

  @impl true
  def init(opts) do
    interval =
      Keyword.get(opts, :interval, Application.get_env(:fio, __MODULE__, [])[:interval] || 60_000)

    {:ok, %{interval: interval}, {:continue, :run}}
  end

  @impl true
  def handle_continue(:run, s), do: {:noreply, tick(s)}

  @impl true
  def handle_info(:run, s), do: {:noreply, tick(s)}

  @impl true
  def handle_call(:run, _from, s) do
    Feeds.reconcile()
    {:reply, :ok, s}
  end

  defp tick(s) do
    Feeds.reconcile()
    Process.send_after(self(), :run, s.interval)
    s
  end
end
