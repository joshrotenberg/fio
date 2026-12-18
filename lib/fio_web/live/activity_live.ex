defmodule FioWeb.ActivityLive do
  @moduledoc """
  Smoke page: the activity tail, updating live from PubSub. Not a design;
  the real screens are package E.
  """

  use FioWeb, :live_view

  @limit 100

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket), do: Fio.Activity.subscribe()

    {:ok, %{"events" => events}} = Fio.Activity.tail(%{"limit" => @limit})

    {:ok,
     socket
     |> assign(page_title: "Activity", node_name: Fio.Node.name(), count: length(events))
     |> assign(failing: [])
     |> doctor()
     |> stream_configure(:events, dom_id: &"event-#{&1["seq"]}")
     |> stream(:events, Enum.reverse(events), limit: @limit)}
  end

  # The health check runs provider commands, so it runs after the page is up.
  defp doctor(socket) do
    if connected?(socket),
      do: start_async(socket, :doctor, fn -> Fio.System.doctor() end),
      else: socket
  end

  @impl true
  def handle_async(:doctor, {:ok, {:ok, %{"checks" => checks}}}, socket),
    do: {:noreply, assign(socket, failing: Enum.filter(checks, &(&1["status"] == "fail")))}

  def handle_async(:doctor, _failed, socket),
    do:
      {:noreply,
       assign(socket, failing: [%{"name" => "doctor", "message" => "health check failed to run"}])}

  # A broadcast means "something changed": re-read the tail in seq order, so
  # out-of-order broadcasts from concurrent appends cannot reorder or evict
  # rows.
  @impl true
  def handle_info({:activity, _event}, socket) do
    {:ok, %{"events" => events}} = Fio.Activity.tail(%{"limit" => @limit})

    {:noreply,
     socket
     |> assign(count: length(events))
     |> stream(:events, Enum.reverse(events), reset: true, limit: @limit)}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} current={:activity}>
      <Layouts.pane_header title="Activity" subtitle={"every event on node #{@node_name}"} />
      <div class="mx-auto w-full max-w-3xl p-4">
        <div :if={@failing != []} id="doctor-failing" role="alert" class="alert alert-error mb-4">
          <div>
            <div class="font-semibold">Health check failing</div>
            <ul>
              <li :for={c <- @failing} id={"doctor-" <> c["name"]}>
                <span class="font-mono">{c["name"]}</span>: {c["message"]}
              </li>
            </ul>
          </div>
        </div>
        <p :if={@count == 0} id="activity-empty" class="text-sm text-base-content/60">
          Nothing yet. Call a tool, for example <code class="font-mono">nodes_self</code>, over MCP.
        </p>
        <div
          id="activity"
          phx-update="stream"
          class={["rounded-box border border-base-300 bg-base-100", @count == 0 && "hidden"]}
        >
          <.list_row :for={{id, e} <- @streams.events} id={id}>
            <:lead>
              <span class="w-8 text-right font-mono text-xs text-base-content/60">{e["seq"]}</span>
            </:lead>
            <:title>{e["summary"]}</:title>
            <:trailing>
              <span class="text-xs text-base-content/60"><.time_stamp at={e["at"]} /></span>
            </:trailing>
            <:meta><span class="font-mono">{e["facility"]} · {e["kind"]}</span></:meta>
          </.list_row>
        </div>
      </div>
    </Layouts.app>
    """
  end
end
