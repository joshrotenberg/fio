defmodule FioWeb.Layouts do
  @moduledoc """
  The root layout, the two themes, and the screen shell every screen draws
  inside: navigation on the left, the main pane, and an optional side pane.
  On the phone the navigation is a bottom bar and the side pane is the
  screen's to place. Shape from design C on the mockups canvas
  (`docs/fio2/mockups`); themes ported from custode's `theme_css/1`.
  """
  use FioWeb, :html

  embed_templates "layouts/*"

  # The screens in the design's "Screens" table, in navigation order. A screen
  # with no path is not built yet: it is listed, muted, so the shape of the
  # product is visible, and it is not a link.
  @screens [
    %{id: :everything, label: "Everything", path: "/", phone: true},
    %{id: :needs_you, label: "Needs you", path: "/needs-you", phone: true},
    %{id: :tasks, label: "Tasks", path: nil, phone: false},
    %{id: :context, label: "Shared context", path: nil, phone: false},
    %{id: :schedules, label: "Schedules and rules", path: nil, phone: false},
    %{id: :nodes, label: "Nodes", path: nil, phone: false},
    %{id: :activity, label: "Activity", path: "/activity", phone: true},
    %{id: :settings, label: "Settings and health", path: nil, phone: false}
  ]

  @doc "The screens in navigation order: `%{id, label, path, phone}`; `path` is nil until built."
  @spec screens() :: [map()]
  def screens, do: @screens

  @doc """
  The screen shell.

      <Layouts.app flash={@flash} current={:activity}>
        <Layouts.pane_header title="Activity" subtitle="every event, live" />
        ...
        <:side>optional side pane, desktop only</:side>
      </Layouts.app>

  `counts` puts a number next to a navigation item (`%{needs_you: 2}`).
  `owners` lists owners under the navigation: `%{name, status}` maps.
  """
  attr :flash, :map, required: true, doc: "the map of flash messages"
  attr :current, :atom, default: nil, doc: "the id of the screen being shown"
  attr :counts, :map, default: %{}
  attr :owners, :list, default: []

  attr :current_scope, :map,
    default: nil,
    doc: "the current [scope](https://phoenix.hexdocs.pm/scopes.html)"

  slot :inner_block, required: true
  slot :side, doc: "the side pane, shown from the lg breakpoint up"

  def app(assigns) do
    assigns = assign(assigns, screens: @screens, node_name: Fio.Node.name())

    ~H"""
    <div id="shell" class="flex h-dvh overflow-hidden">
      <nav
        id="nav"
        aria-label="Screens"
        class="hidden w-60 shrink-0 flex-col border-r border-base-300 bg-base-100 md:flex"
      >
        <div class="flex items-center gap-2 px-4 py-4">
          <.brand_mark />
          <span class="font-semibold">fio</span>
          <span class="ml-auto truncate font-mono text-xs text-base-content/60">{@node_name}</span>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto">
          <ul class="menu w-full gap-0.5 px-2">
            <li :for={s <- @screens}>
              <.nav_item screen={s} current={@current} count={@counts[s.id]} />
            </li>
          </ul>
          <div :if={@owners != []} id="nav-owners" class="mt-4 px-2">
            <h2 class="px-3 pb-1 text-xs font-medium uppercase tracking-wide text-base-content/60">
              Owners
            </h2>
            <ul class="menu w-full gap-0.5 p-0">
              <li :for={o <- @owners}>
                <span class="flex items-center gap-2 text-sm">
                  <FioWeb.Components.status_dot status={o.status} />
                  <span class="truncate">{o.name}</span>
                  <span class="ml-auto shrink-0 text-xs text-base-content/60">
                    {FioWeb.Components.status_label(o.status)}
                  </span>
                </span>
              </li>
            </ul>
          </div>
        </div>
        <div class="border-t border-base-300 px-4 py-3">
          <.theme_toggle id="theme-toggle-nav" label />
        </div>
      </nav>

      <main id="main" class="flex min-w-0 flex-1 flex-col overflow-y-auto pb-16 md:pb-0">
        {render_slot(@inner_block)}
      </main>

      <aside
        :if={@side != []}
        id="side"
        class="hidden w-80 shrink-0 flex-col overflow-y-auto border-l border-base-300 bg-base-100 lg:flex xl:w-96"
      >
        {render_slot(@side)}
      </aside>

      <nav
        id="bottom-bar"
        aria-label="Screens"
        class="dock dock-sm border-t border-base-300 md:hidden"
      >
        <.dock_item
          :for={s <- @screens}
          :if={s.phone}
          screen={s}
          current={@current}
          count={@counts[s.id]}
        />
      </nav>
    </div>

    <.flash_group flash={@flash} />
    """
  end

  attr :screen, :map, required: true
  attr :current, :atom, required: true
  attr :count, :integer, default: nil

  defp nav_item(%{screen: %{path: nil}} = assigns) do
    ~H"""
    <span
      id={"nav-#{@screen.id}"}
      class="menu-disabled text-sm text-base-content/40"
      title="Not built yet"
      aria-disabled="true"
    >
      {@screen.label}
    </span>
    """
  end

  defp nav_item(assigns) do
    ~H"""
    <.link
      id={"nav-#{@screen.id}"}
      navigate={@screen.path}
      class={["text-sm", @current == @screen.id && "bg-primary/10 font-medium text-primary"]}
      aria-current={@current == @screen.id && "page"}
    >
      {@screen.label}
      <span :if={@count} data-count class="ml-auto font-mono text-xs text-base-content/60">{@count}</span>
    </.link>
    """
  end

  attr :screen, :map, required: true
  attr :current, :atom, required: true
  attr :count, :integer, default: nil

  defp dock_item(%{screen: %{path: nil}} = assigns) do
    ~H"""
    <span id={"dock-#{@screen.id}"} class="text-base-content/40" aria-disabled="true">
      <span class="dock-label">{@screen.label}</span>
    </span>
    """
  end

  defp dock_item(assigns) do
    ~H"""
    <.link
      id={"dock-#{@screen.id}"}
      navigate={@screen.path}
      class={[@current == @screen.id && "dock-active"]}
      aria-current={@current == @screen.id && "page"}
    >
      <span class="dock-label">
        {@screen.label}<span :if={@count} class="ml-1 font-mono">{@count}</span>
      </span>
    </.link>
    """
  end

  @doc """
  The bar at the top of the main pane: the screen's title, a short subtitle,
  and actions. On the phone it also carries the brand and the theme button,
  since the navigation is hidden there.
  """
  attr :title, :string, required: true
  attr :subtitle, :string, default: nil
  attr :count, :integer, default: nil
  slot :actions

  def pane_header(assigns) do
    ~H"""
    <header
      id="pane-header"
      class="sticky top-0 z-10 flex items-center gap-3 border-b border-base-300 bg-base-100 px-4 py-3"
    >
      <span class="md:hidden"><.brand_mark /></span>
      <h1 class="text-base font-semibold">
        {@title}<span :if={@count} class="ml-1.5 text-warning">{@count}</span>
      </h1>
      <span :if={@subtitle} class="hidden truncate text-sm text-base-content/60 sm:inline">
        {@subtitle}
      </span>
      <div class="ml-auto flex items-center gap-2">
        {render_slot(@actions)}
        <span class="md:hidden"><.theme_toggle id="theme-toggle-bar" /></span>
      </div>
    </header>
    """
  end

  defp brand_mark(assigns) do
    ~H"""
    <span class="grid size-7 place-items-center rounded-md bg-neutral text-sm font-semibold text-neutral-content">
      f
    </span>
    """
  end

  attr :id, :string, required: true
  attr :label, :boolean, default: false

  # phx-update="ignore": the root layout's script sets aria-pressed and the
  # title on the client, and a patch must not reset them.
  defp theme_toggle(assigns) do
    ~H"""
    <button
      id={@id}
      type="button"
      data-theme-toggle
      phx-update="ignore"
      aria-label="Switch between light and dark theme"
      class="btn btn-ghost btn-sm gap-2 px-2 font-normal text-base-content/70"
    >
      <span aria-hidden="true">◐</span>
      <span :if={@label}>Theme</span>
    </button>
    """
  end

  @doc """
  The two daisyUI themes, as CSS variables: `fio` (light, the mockup palette)
  and `fio-dark`. They are tokens and nothing else; a screen uses the semantic
  classes and wears either theme unchanged. One meaning per colour family:
  warning wants you, info is working, success is ready or done, error is
  blocked or failed, muted text is ambient.
  """
  def theme_css(assigns) do
    ~H"""
    <style>
      [data-theme="fio"] {
        color-scheme: light;
        --color-base-100: #ffffff;
        --color-base-200: #f4f5f7;
        --color-base-300: #e1e3e8;
        --color-base-content: #16181d;
        --color-primary: #2448c8;
        --color-primary-content: #ffffff;
        --color-secondary: #5b6170;
        --color-secondary-content: #ffffff;
        --color-accent: #2448c8;
        --color-accent-content: #ffffff;
        --color-neutral: #16181d;
        --color-neutral-content: #ffffff;
        --color-info: #2448c8;
        --color-info-content: #ffffff;
        --color-success: #1f7a4d;
        --color-success-content: #ffffff;
        --color-warning: #b4500a;
        --color-warning-content: #ffffff;
        --color-error: #c0262d;
        --color-error-content: #ffffff;
      }

      [data-theme="fio-dark"] {
        color-scheme: dark;
        --color-base-100: #1b1d22;
        --color-base-200: #131418;
        --color-base-300: #2e3139;
        --color-base-content: #e6e8ec;
        --color-primary: #7c9bff;
        --color-primary-content: #0e1120;
        --color-secondary: #9aa0ad;
        --color-secondary-content: #131418;
        --color-accent: #7c9bff;
        --color-accent-content: #0e1120;
        --color-neutral: #e6e8ec;
        --color-neutral-content: #131418;
        --color-info: #7c9bff;
        --color-info-content: #0e1120;
        --color-success: #5bc48e;
        --color-success-content: #0d1f16;
        --color-warning: #f0a060;
        --color-warning-content: #24140a;
        --color-error: #f2777c;
        --color-error-content: #2a1012;
      }

      [data-theme="fio"], [data-theme="fio-dark"] {
        --radius-selector: 0.5rem;
        --radius-field: 0.5rem;
        --radius-box: 0.75rem;
        --border: 1px;
        --depth: 0;
        --noise: 0;
      }
    </style>
    """
  end

  @doc """
  Shows the flash group with standard titles and content.

  ## Examples

      <.flash_group flash={@flash} />
  """
  attr :flash, :map, required: true, doc: "the map of flash messages"
  attr :id, :string, default: "flash-group", doc: "the optional id of flash container"

  def flash_group(assigns) do
    ~H"""
    <div id={@id} aria-live="polite">
      <.flash kind={:info} flash={@flash} />
      <.flash kind={:error} flash={@flash} />
    </div>
    """
  end
end
