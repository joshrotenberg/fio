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
     |> stream_configure(:events, dom_id: &"event-#{&1["seq"]}")
     |> stream(:events, Enum.reverse(events), limit: @limit)}
  end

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
    <Layouts.app flash={@flash}>
      <div class="flex items-baseline justify-between">
        <h1 class="text-xl font-semibold">Activity</h1>
        <span class="text-sm opacity-60">node {@node_name}</span>
      </div>
      <p :if={@count == 0} id="activity-empty" class="opacity-60">
        Nothing yet. Call a tool, for example <code>nodes_self</code>, over MCP.
      </p>
      <ul id="activity" phx-update="stream" class="list bg-base-100 rounded-box shadow-sm">
        <li :for={{id, e} <- @streams.events} id={id} class="list-row">
          <span class="font-mono text-xs opacity-60">{e["seq"]}</span>
          <div>
            <div>{e["summary"]}</div>
            <div class="text-xs opacity-60">
              {e["facility"]} · {e["kind"]} · {e["at"]}
            </div>
          </div>
        </li>
      </ul>
    </Layouts.app>
    """
  end
end
