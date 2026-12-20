defmodule FioWeb.EverythingLive do
  @moduledoc """
  Everything: the leader conversation, what needs you, and the tasks pane
  (design C main on the mockups canvas). Reads Conversation, Attention and
  Tasks through `FioWeb.Sources`; until those facilities exist they are
  fakes. On the phone the tasks pane is a second view of the main pane.
  """

  use FioWeb, :live_view

  alias FioWeb.Sources

  @read_only "the screens are read-only on this node until sign-in"

  @filters [
    {"all", "All", nil},
    {"needs_input", "Needs you", "needs_input"},
    {"ready_for_review", "Review", "ready_for_review"},
    {"working", "Working", "working"}
  ]

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket) do
      Sources.conversation().subscribe()
      Sources.tasks().subscribe()
    end

    {:ok,
     socket
     |> assign(page_title: "Everything", pane: "conversation", filter: "all", filters: @filters)
     |> assign(read_only: Sources.read_only?())
     |> assign(form: to_form(%{"text" => ""}, as: :message))
     |> load_conversation()
     |> load_tasks()}
  end

  @impl true
  def handle_info({:conversation, _change}, socket), do: {:noreply, load_conversation(socket)}
  def handle_info({:tasks, _change}, socket), do: {:noreply, load_tasks(socket)}
  # Attention and Owners: the shell hook already re-read them.
  def handle_info(_message, socket), do: {:noreply, socket}

  @impl true
  def handle_event("pane", %{"pane" => pane}, socket) when pane in ~w(conversation tasks),
    do: {:noreply, assign(socket, pane: pane)}

  def handle_event("filter", %{"filter" => filter}, socket) do
    if List.keymember?(@filters, filter, 0),
      do: {:noreply, socket |> assign(filter: filter) |> load_tasks()},
      else: {:noreply, socket}
  end

  # Track the draft, so clearing it after a post is a change LiveView sends.
  def handle_event("draft", %{"message" => params}, socket),
    do: {:noreply, assign(socket, form: to_form(params, as: :message))}

  def handle_event("post", %{"message" => %{"text" => text}}, socket) when is_binary(text) do
    # At call time: the node's reach can change after the page mounted.
    if Sources.read_only?(),
      do: {:noreply, socket |> assign(read_only: true) |> put_flash(:error, @read_only)},
      else: post(socket, text)
  end

  def handle_event("post", _params, socket),
    do: {:noreply, put_flash(socket, :error, "a message is text")}

  defp post(socket, text) do
    case Sources.conversation().post(%{"text" => text}) do
      {:ok, _} -> {:noreply, assign(socket, form: to_form(%{"text" => ""}, as: :message))}
      {:error, _code, message} -> {:noreply, put_flash(socket, :error, message)}
    end
  end

  defp load_conversation(socket) do
    {:ok, %{"messages" => messages}} = Sources.conversation().list(%{})
    assign(socket, messages: messages)
  end

  defp load_tasks(socket) do
    {_, _, state} = List.keyfind(@filters, socket.assigns.filter, 0)

    {:ok, %{"tasks" => tasks}} =
      Sources.tasks().list(if state, do: %{"state" => state}, else: %{})

    assign(socket, tasks: tasks)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} current={:everything} counts={@shell_counts} owners={@shell_owners}>
      <Layouts.pane_header title="Everything" subtitle="one conversation · every owner">
        <:actions>
          <div class="join lg:hidden" role="group" aria-label="View">
            <button
              :for={{id, label} <- [{"conversation", "Chat"}, {"tasks", "Tasks"}]}
              id={"pane-#{id}"}
              type="button"
              phx-click="pane"
              phx-value-pane={id}
              aria-pressed={to_string(@pane == id)}
              class={["btn btn-xs join-item", if(@pane == id, do: "btn-neutral", else: "btn-ghost")]}
            >
              {label}
            </button>
          </div>
        </:actions>
      </Layouts.pane_header>

      <div
        id="conversation-pane"
        class={["flex min-h-0 flex-1 flex-col", @pane == "tasks" && "max-lg:hidden"]}
      >
        <.link
          :if={@shell_counts[:needs_you]}
          id="needs-you-banner"
          navigate={~p"/needs-you"}
          class="mx-4 mt-4 flex items-center gap-2 rounded-box border border-warning/40 bg-base-100 px-4 py-2 text-sm"
        >
          <.status_dot status="needs_input" />
          <span>
            {@shell_counts[:needs_you]} {if @shell_counts[:needs_you] == 1,
              do: "thing needs",
              else: "things need"} you
          </span>
          <span class="ml-auto text-base-content/60">Open</span>
        </.link>

        <ol id="conversation" class="flex flex-1 flex-col gap-3 p-4" aria-label="Conversation">
          <li :if={@messages == []} id="conversation-empty" class="text-sm text-base-content/60">
            No messages yet.
          </li>
          <li
            :for={m <- @messages}
            id={dom_id("message", m["id"])}
            class={[
              "flex flex-col gap-1",
              if(m["from"] == "you", do: "items-end", else: "items-start")
            ]}
          >
            <span class="px-1 text-xs text-base-content/60">
              <span class="font-mono">{m["from"]}</span>
              · <.time_stamp at={m["at"]} format={:clock} id={dom_id("time", m["id"])} />
            </span>
            <div class={[
              "max-w-[min(36rem,90%)] whitespace-pre-line rounded-box px-4 py-2 text-sm",
              if(m["from"] == "you",
                do: "bg-primary text-primary-content",
                else: "border border-base-300 bg-base-100"
              )
            ]}>
              {m["text"]}
            </div>
          </li>
        </ol>

        <.form
          for={@form}
          id="composer"
          phx-change="draft"
          phx-submit="post"
          class="sticky bottom-0 flex gap-2 border-t border-base-300 bg-base-100 p-3"
        >
          <label for="composer-text" class="sr-only">Message the leader</label>
          <input
            id="composer-text"
            name={@form[:text].name}
            value={@form[:text].value}
            placeholder={if @read_only, do: "Read-only until sign-in", else: "Message the leader"}
            autocomplete="off"
            disabled={@read_only}
            class="input input-sm w-full"
          />
          <button type="submit" disabled={@read_only} class="btn btn-sm btn-primary">Send</button>
        </.form>
      </div>

      <div
        id="tasks-phone-wrap"
        class={["flex min-h-0 flex-1 flex-col bg-base-100 lg:hidden", @pane != "tasks" && "hidden"]}
      >
        <.tasks_pane id="tasks-phone" tasks={@tasks} filter={@filter} filters={@filters} />
      </div>

      <:side>
        <.tasks_pane id="tasks" tasks={@tasks} filter={@filter} filters={@filters} />
      </:side>
    </Layouts.app>
    """
  end

  attr :id, :string, required: true
  attr :tasks, :list, required: true
  attr :filter, :string, required: true
  attr :filters, :list, required: true

  defp tasks_pane(assigns) do
    ~H"""
    <section id={@id} aria-labelledby={"#{@id}-title"} class="flex flex-col">
      <div class="px-4 pt-4 pb-2">
        <h2 id={"#{@id}-title"} class="font-semibold">Tasks</h2>
        <div class="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Filter tasks">
          <button
            :for={{id, label, _state} <- @filters}
            id={"#{@id}-filter-#{id}"}
            type="button"
            phx-click="filter"
            phx-value-filter={id}
            aria-pressed={to_string(@filter == id)}
            class={[
              "btn btn-xs rounded-full",
              if(@filter == id, do: "btn-neutral", else: "btn-ghost bg-base-200")
            ]}
          >
            {label}
          </button>
        </div>
      </div>
      <p :if={@tasks == []} id={"#{@id}-empty"} class="px-4 py-3 text-sm text-base-content/60">
        No tasks here.
      </p>
      <div>
        <.list_row :for={t <- @tasks} id={dom_id(@id, t["id"])}>
          <:lead><.status_dot status={t["state"]} /></:lead>
          <:title>{t["title"]}</:title>
          <:trailing><.provider_chip :if={t["provider"]} provider={t["provider"]} /></:trailing>
          <:meta>
            <.status_text status={t["state"]} />
            <span :if={t["owner"]}> · <span class="font-mono">{t["owner"]}</span></span>
            <span :if={t["last_report"]}> · {t["last_report"]}</span>
          </:meta>
        </.list_row>
      </div>
    </section>
    """
  end
end
