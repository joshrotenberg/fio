defmodule FioWeb.Components do
  @moduledoc """
  The pieces every screen draws: a provider chip, a kind chip, a status dot
  and label, a needs-you card, a list row and a time stamp. Imported into
  every LiveView and HTML module.

  Rules, ported from custode's `guides/ui-hierarchy.md`:

  - One status vocabulary. A status renders only through `status_dot/1`,
    `status_text/1` or `status_label/1`, never as an inline string.
  - One meaning per colour family: warning wants you, info is working,
    success is ready or done, error is blocked or failed. Ambient states
    (paused, scheduled, quiet, stopped) are muted text and carry no colour;
    the absence of alarm is the signal.
  - Only "wants you" and "blocked" may shout. A needs-you card is quiet
    content with a warning edge, not an alert.
  - Names, ids and metadata are set in the mono face.
  """

  use Phoenix.Component

  # Every status a screen draws, from the design's records: Task states,
  # the derived owner signal (design "Attention and Policy"), and job states
  # from gen_agent_server. {label, tone}; tone nil is ambient.
  @statuses %{
    "needs_input" => {"Needs you", :warning},
    "needs_answer" => {"Needs answer", :warning},
    "needs_approval" => {"Needs approval", :warning},
    "failing_check" => {"Failing check", :error},
    "budget_reached" => {"Budget reached", :error},
    "stalled" => {"Stalled", :error},
    "failed" => {"Failed", :error},
    "lost" => {"Lost", :error},
    "working" => {"Working", :info},
    "running" => {"Running", :info},
    "queued" => {"Queued", :info},
    "ready_for_review" => {"Ready for review", :success},
    "done" => {"Done", :success},
    "completed" => {"Completed", :success},
    "paused" => {"Paused", nil},
    "scheduled" => {"Scheduled", nil},
    "quiet" => {"Quiet", nil},
    "idle" => {"Idle", nil},
    "stopped" => {"Stopped", nil},
    "dropped" => {"Dropped", nil},
    "cancelled" => {"Cancelled", nil}
  }

  @doc "Every status the screens have a word for."
  @spec statuses() :: [String.t()]
  def statuses, do: Map.keys(@statuses)

  @doc "The word for a status. Unknown statuses read as their own name, humanized."
  @spec status_label(atom() | String.t()) :: String.t()
  def status_label(status) do
    case Map.fetch(@statuses, to_string(status)) do
      {:ok, {label, _tone}} -> label
      :error -> status |> to_string() |> String.replace("_", " ") |> String.capitalize()
    end
  end

  @doc "The tone of a status: `:warning`, `:error`, `:info`, `:success`, or nil for ambient."
  @spec status_tone(atom() | String.t()) :: :warning | :error | :info | :success | nil
  def status_tone(status) do
    case Map.fetch(@statuses, to_string(status)) do
      {:ok, {_label, tone}} -> tone
      :error -> nil
    end
  end

  # Literal class strings: the Tailwind browser build only generates classes
  # it finds in the page, and these are found because they are rendered.
  defp ring_class(:warning), do: "border-warning"
  defp ring_class(:error), do: "border-error bg-error"
  defp ring_class(:info), do: "border-info"
  defp ring_class(:success), do: "border-success"
  defp ring_class(nil), do: "border-base-content/30"

  defp text_class(:warning), do: "text-warning"
  defp text_class(:error), do: "text-error"
  defp text_class(:info), do: "text-info"
  defp text_class(:success), do: "text-success"
  defp text_class(nil), do: "text-base-content/60"

  @doc """
  A DOM id for a record id. Record ids carry slashes (`laptop/ask/3`), which
  are legal in an id but not in a CSS selector; this keeps ids selectable.
  """
  @spec dom_id(String.t(), String.t()) :: String.t()
  def dom_id(prefix, record_id) do
    # The hash keeps ids apart that differ only in replaced characters.
    hash = record_id |> :erlang.phash2() |> Integer.to_string(36)
    "#{prefix}-#{String.replace(record_id, ~r/[^A-Za-z0-9_-]/, "-")}-#{hash}"
  end

  attr :status, :any, required: true, doc: "a status from `statuses/0` (atom or string)"
  attr :class, :any, default: nil

  @doc "A small ring in the status colour, with the status word for screen readers."
  def status_dot(assigns) do
    assigns = assign(assigns, tone: status_tone(assigns.status))

    ~H"""
    <span
      class={[
        "inline-block size-2.5 shrink-0 rounded-full border-2",
        ring_class(@tone),
        @class
      ]}
      data-status={@status}
      title={status_label(@status)}
    >
      <span class="sr-only">{status_label(@status)}</span>
    </span>
    """
  end

  attr :status, :any, required: true
  attr :class, :any, default: nil

  @doc "The status word in the status colour; ambient states are muted."
  def status_text(assigns) do
    assigns = assign(assigns, tone: status_tone(assigns.status))

    ~H"""
    <span class={["font-medium", text_class(@tone), @class]} data-status={@status}>
      {status_label(@status)}
    </span>
    """
  end

  attr :provider, :string,
    required: true,
    doc: "the backend's name, as data from the persona or configuration"

  attr :class, :any, default: nil

  @doc """
  Which backend runs the work. fio is backend agnostic (design, "Three
  kinds of agent"): the chip shows the name it is given, from the persona or
  configuration, and looks the same for every backend. No provider is named,
  styled or ordered here.
  """
  def provider_chip(assigns) do
    ~H"""
    <span
      class={["badge badge-outline badge-sm shrink-0 whitespace-nowrap font-medium", @class]}
      data-provider={@provider}
    >
      {@provider}
    </span>
    """
  end

  attr :kind, :string, required: true, doc: "leader, owner or task"
  attr :class, :any, default: nil

  @doc "Which kind of agent: leader, owner or task. Ambient, so muted."
  def kind_chip(assigns) do
    ~H"""
    <span
      class={[
        "badge badge-ghost badge-sm shrink-0 font-mono text-base-content/70",
        @class
      ]}
      data-kind={@kind}
    >
      {@kind}
    </span>
    """
  end

  attr :at, :any, required: true, doc: "a DateTime or an ISO 8601 string"

  attr :format, :atom,
    default: :relative,
    values: [:relative, :clock],
    doc: "relative (\"4 min ago\") or clock (\"2:36 PM\", in the browser's time zone)"

  attr :id, :string,
    default: nil,
    doc: "needed for :clock, so the LocalTime hook can rewrite it in local time"

  attr :now, :any, default: nil, doc: "the time to measure from; defaults to now"
  attr :class, :any, default: nil

  @doc """
  A time. Relative by default, with the absolute time on hover. `:clock`
  renders the time of day in UTC and, given an `id`, the LocalTime hook in
  the root layout rewrites it in the browser's time zone. Relative text is
  computed when the screen renders and does not tick.
  """
  def time_stamp(assigns) do
    at = parse_time(assigns.at)
    now = assigns.now || DateTime.utc_now()

    assigns =
      assign(assigns,
        iso: at && DateTime.to_iso8601(at),
        text: time_text(at, now, assigns.format),
        absolute: at && Calendar.strftime(at, "%Y-%m-%d %H:%M UTC")
      )

    ~H"""
    <time
      id={@id}
      datetime={@iso}
      title={@absolute}
      phx-hook={@format == :clock && @id && "LocalTime"}
      class={["whitespace-nowrap", @class]}
    >
      {@text}
    </time>
    """
  end

  @doc "The text of a time stamp: relative to `now`, or the time of day in UTC."
  @spec time_text(DateTime.t() | nil, DateTime.t(), :relative | :clock) :: String.t()
  def time_text(nil, _now, _format), do: "?"

  def time_text(at, _now, :clock), do: Calendar.strftime(at, "%-I:%M %p UTC")

  def time_text(at, now, :relative) do
    seconds = DateTime.diff(now, at)

    cond do
      seconds < 60 -> "just now"
      seconds < 3_600 -> "#{div(seconds, 60)} min ago"
      seconds < 86_400 -> "#{div(seconds, 3_600)} h ago"
      true -> "#{div(seconds, 86_400)} d ago"
    end
  end

  # Always UTC, so the server's fallback text is true when it says UTC.
  defp parse_time(%DateTime{} = at), do: DateTime.shift_zone!(at, "Etc/UTC")

  defp parse_time(at) when is_binary(at) do
    case DateTime.from_iso8601(at) do
      {:ok, parsed, _offset} -> parsed
      {:error, _reason} -> nil
    end
  end

  defp parse_time(_other), do: nil

  attr :id, :string, required: true
  attr :class, :any, default: nil
  attr :rest, :global
  slot :lead, doc: "left of the text, usually a status dot"
  slot :title, required: true
  slot :trailing, doc: "right of the title, usually a provider chip"
  slot :meta, doc: "the second line: status and a short note"

  @doc """
  One row of a list: a lead mark, a title with something on its right, and a
  muted second line.

      <.list_row id="task-1">
        <:lead><.status_dot status="working" /></:lead>
        <:title>Unattended worker pools</:title>
        <:trailing><.provider_chip provider="claude" /></:trailing>
        <:meta><.status_text status="working" /> · interval 76</:meta>
      </.list_row>
  """
  def list_row(assigns) do
    ~H"""
    <div
      id={@id}
      class={["flex items-start gap-3 border-b border-base-300 px-4 py-3 last:border-b-0", @class]}
      {@rest}
    >
      <span :if={@lead != []} class="mt-1.5 flex shrink-0">{render_slot(@lead)}</span>
      <div class="min-w-0 flex-1">
        <div class="flex items-start gap-2">
          <span class="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">
            {render_slot(@title)}
          </span>
          {render_slot(@trailing)}
        </div>
        <div :if={@meta != []} class="mt-0.5 text-xs text-base-content/60">
          {render_slot(@meta)}
        </div>
      </div>
    </div>
    """
  end

  attr :id, :string, required: true
  attr :from, :string, required: true, doc: "who is asking: an owner's name, or the leader"
  attr :title, :string, required: true, doc: "the question, as one line"
  attr :at, :any, default: nil, doc: "when it was asked"
  attr :now, :any, default: nil
  attr :class, :any, default: nil
  slot :inner_block, doc: "what the decision is about, at reading weight"
  slot :actions, doc: "the answers, as buttons; the first is the recommended one"
  slot :footer, doc: "what happens if nobody answers"

  @doc """
  Something that needs you: a question or an approval. Quiet content with a
  warning edge; the answers are buttons, recommended first, and the footer
  says what happens if you do not answer.
  """
  def needs_you_card(assigns) do
    ~H"""
    <article
      id={@id}
      class={["rounded-box border border-warning/40 bg-base-100 p-4", @class]}
      aria-labelledby={"#{@id}-title"}
    >
      <header class="flex items-baseline gap-2">
        <span class="truncate text-xs font-semibold uppercase tracking-wide text-warning">
          {@from}
        </span>
        <span :if={@at} class="ml-auto text-xs text-base-content/60">
          <.time_stamp at={@at} now={@now} />
        </span>
      </header>
      <h3 id={"#{@id}-title"} class="mt-1 text-base font-semibold">{@title}</h3>
      <div :if={@inner_block != []} class="mt-1 text-sm text-base-content/80">
        {render_slot(@inner_block)}
      </div>
      <div :if={@actions != []} class="mt-3 grid grid-cols-2 gap-2">
        {render_slot(@actions)}
      </div>
      <p :if={@footer != []} class="mt-2 text-xs text-base-content/60">
        {render_slot(@footer)}
      </p>
    </article>
    """
  end
end
