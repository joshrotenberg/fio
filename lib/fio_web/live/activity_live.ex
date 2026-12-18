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

  # Attention, Owners and the like: the shell hook already handled them.
  def handle_info(_message, socket), do: {:noreply, socket}

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} current={:activity} counts={@shell_counts} owners={@shell_owners}>
      <Layouts.pane_header title="Activity" subtitle={"every event on node #{@node_name}"} />
      <div class="mx-auto w-full max-w-3xl p-4">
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
