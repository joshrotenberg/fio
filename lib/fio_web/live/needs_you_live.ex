defmodule FioWeb.NeedsYouLive do
  @moduledoc """
  Needs you: every open question, approval and alert, in that order and the
  oldest first, each with its answers and what happens if you do not answer
  (the Needs-you inbox on the mockups canvas). Reads Attention through
  `FioWeb.Sources` and the latest Activity. Answers call the design's
  `attention_answer`, `attention_approve`, `attention_reject` and
  `attention_dismiss` functions, so there is no side door. A question with
  no options takes a free-text answer. While the screens are read-only
  (`FioWeb.Sources.read_only?/0`) no controls are drawn, and the source
  refuses a settle anyway.

  It does not subscribe to Attention itself: `FioWeb.Shell` (the
  `:screens` live_session's on_mount) does, and lets each `{:attention, _}`
  message through to here. Mount it in that live_session.
  """

  use FioWeb, :live_view

  alias FioWeb.Sources

  @recent 5
  @max_answer 4096

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket), do: Fio.Activity.subscribe()

    {:ok,
     socket
     |> assign(page_title: "Needs you", read_only: FioWeb.Sources.read_only?())
     |> load_items()
     |> load_recent()}
  end

  @impl true
  def handle_info({:attention, _change}, socket), do: {:noreply, load_items(socket)}
  def handle_info({:activity, _event}, socket), do: {:noreply, load_recent(socket)}
  def handle_info(_message, socket), do: {:noreply, socket}

  @impl true
  # Option buttons and the free-text field share one checked path.
  def handle_event("answer", %{"id" => id, "answer" => answer}, socket),
    do: answer(socket, id, answer)

  def handle_event("answer_text", %{"item_id" => id, "answer" => answer}, socket),
    do: answer(socket, id, answer)

  def handle_event(event, _params, socket) when event in ~w(answer answer_text),
    do: answer(socket, nil, nil)

  def handle_event("dismiss", %{"id" => id}, socket),
    do: decide(socket, Sources.attention().dismiss(%{"id" => id}))

  def handle_event("approve", %{"id" => id}, socket),
    do: decide(socket, Sources.attention().approve(%{"id" => id}))

  def handle_event("reject", %{"id" => id}, socket),
    do: decide(socket, Sources.attention().reject(%{"id" => id}))

  defp answer(socket, id, answer)
       when is_binary(id) and is_binary(answer) and byte_size(answer) <= @max_answer,
       do: decide(socket, Sources.attention().answer(%{"id" => id, "answer" => answer}))

  defp answer(socket, _id, _answer),
    do: {:noreply, put_flash(socket, :error, "an answer is text of at most 4096 bytes")}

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
      <p
        :if={@read_only}
        id="read-only"
        class="mx-auto w-full max-w-2xl px-4 pt-4 text-sm text-base-content/60"
      >
        Read-only: this node is reachable beyond this machine, so the screens cannot settle items until sign-in.
      </p>
      <div class="mx-auto flex w-full max-w-2xl flex-col gap-3 p-4">
        <p :if={@items == []} id="needs-you-empty" class="text-sm text-base-content/60">
          Nothing needs you.
        </p>

        <.needs_you_card
          :for={item <- @items}
          id={dom_id("item", item["id"])}
          from={item["from"]}
          title={item["question"] || item["action"] || item["message"]}
          at={item["at"]}
        >
          {item["context"]}
          <p :if={item["risk"]} class="mt-1" data-risk>
            <span class="font-medium">Risk:</span> {item["risk"]}
          </p>
          <:actions :if={!@read_only}>
            <%= cond do %>
              <% item["kind"] == "ask" and (item["options"] || []) == [] -> %>
                <form
                  id={dom_id("answer", item["id"])}
                  phx-submit="answer_text"
                  class="flex w-full flex-col gap-2"
                >
                  <input type="hidden" name="item_id" value={item["id"]} />
                  <textarea
                    name="answer"
                    rows="2"
                    required
                    maxlength="4096"
                    aria-label="Your answer"
                    class="textarea w-full"
                  ></textarea>
                  <button type="submit" phx-disable-with="Sending…" class="btn btn-neutral self-end">
                    Send
                  </button>
                </form>
              <% item["kind"] == "ask" -> %>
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
              <% item["kind"] == "alert" -> %>
                <button
                  type="button"
                  phx-click="dismiss"
                  phx-value-id={item["id"]}
                  phx-disable-with="Dismissing…"
                  class="btn btn-outline"
                >
                  Dismiss
                </button>
              <% true -> %>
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
