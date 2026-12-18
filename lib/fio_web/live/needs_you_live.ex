defmodule FioWeb.NeedsYouLive do
  @moduledoc """
  Needs you: every open question and approval, questions first and the
  oldest first, each with its answers and what happens if you do not answer
  (the Needs-you inbox on the mockups canvas). Reads Attention through
  `FioWeb.Sources`, a fake until stage two, and the latest Activity.
  Answers call the design's `attention_answer`, `attention_approve` and
  `attention_reject` functions, so there is no side door.

  It does not subscribe to Attention itself: `FioWeb.Shell` (the
  `:screens` live_session's on_mount) does, and lets each `{:attention, _}`
  message through to here. Mount it in that live_session.
  """

  use FioWeb, :live_view

  alias FioWeb.Sources

  @recent 5

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket), do: Fio.Activity.subscribe()

    {:ok,
     socket
     |> assign(page_title: "Needs you")
     |> load_items()
     |> load_recent()}
  end

  @impl true
  def handle_info({:attention, _change}, socket), do: {:noreply, load_items(socket)}
  def handle_info({:activity, _event}, socket), do: {:noreply, load_recent(socket)}
  def handle_info(_message, socket), do: {:noreply, socket}

  @impl true
  def handle_event("answer", %{"id" => id, "answer" => answer}, socket),
    do: decide(socket, Sources.attention().answer(%{"id" => id, "answer" => answer}))

  def handle_event("approve", %{"id" => id}, socket),
    do: decide(socket, Sources.attention().approve(%{"id" => id}))

  def handle_event("reject", %{"id" => id}, socket),
    do: decide(socket, Sources.attention().reject(%{"id" => id}))

  # The change arrives on PubSub too; re-reading here keeps this view right
  # even if the broadcast is slow, and an error is shown, not swallowed.
  defp decide(socket, {:ok, _item}), do: {:noreply, load_items(socket)}

  defp decide(socket, {:error, _code, message}),
    do: {:noreply, socket |> put_flash(:error, message) |> load_items()}

  defp load_items(socket) do
    {:ok, %{"items" => items}} = Sources.attention().list(%{})
    assign(socket, items: items)
  end

  defp load_recent(socket) do
    {:ok, %{"events" => events}} = Fio.Activity.tail(%{"limit" => @recent})
    assign(socket, recent: Enum.reverse(events))
  end

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} current={:needs_you} counts={@shell_counts} owners={@shell_owners}>
      <Layouts.pane_header
        title="Needs you"
        count={if @items != [], do: length(@items)}
        subtitle="questions and approvals, oldest first"
      />
      <div class="mx-auto flex w-full max-w-2xl flex-col gap-3 p-4">
        <p :if={@items == []} id="needs-you-empty" class="text-sm text-base-content/60">
          Nothing needs you.
        </p>

        <.needs_you_card
          :for={item <- @items}
          id={dom_id("item", item["id"])}
          from={item["from"]}
          title={item["question"] || item["action"]}
          at={item["at"]}
        >
          {item["context"]}
          <:actions>
            <%= if item["kind"] == "ask" do %>
              <button
                :for={{option, i} <- Enum.with_index(item["options"] || [])}
                type="button"
                phx-click="answer"
                phx-value-id={item["id"]}
                phx-value-answer={option}
                phx-disable-with="Sending…"
                class={[
                  "btn h-auto min-h-10 py-2",
                  if(i == 0, do: "btn-neutral", else: "btn-outline")
                ]}
              >
                {option}
              </button>
            <% else %>
              <button
                type="button"
                phx-click="approve"
                phx-value-id={item["id"]}
                phx-disable-with="Approving…"
                class="btn btn-neutral"
              >
                Approve
              </button>
              <button
                type="button"
                phx-click="reject"
                phx-value-id={item["id"]}
                phx-disable-with="Rejecting…"
                class="btn btn-outline"
              >
                Reject
              </button>
            <% end %>
          </:actions>
          <:footer :if={item["if_unanswered"]}>If you don't answer: {item["if_unanswered"]}</:footer>
        </.needs_you_card>

        <section :if={@recent != []} id="recent" aria-labelledby="recent-title" class="mt-4">
          <h2
            id="recent-title"
            class="px-1 pb-2 text-xs font-semibold uppercase tracking-wide text-base-content/60"
          >
            Recent activity
          </h2>
          <div class="rounded-box border border-base-300 bg-base-100">
            <.list_row :for={e <- @recent} id={"recent-#{e["seq"]}"}>
              <:title>{e["summary"]}</:title>
              <:trailing>
                <span class="text-xs text-base-content/60"><.time_stamp at={e["at"]} /></span>
              </:trailing>
            </.list_row>
          </div>
        </section>
      </div>
    </Layouts.app>
    """
  end
end
