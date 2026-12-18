defmodule FioWeb.EverythingLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest
  import FioWeb.Components, only: [dom_id: 2]

  alias Fio.Fake.{Attention, Conversation, Store, Tasks}

  setup do
    Store.reset()
    on_exit(&Store.reset/0)
  end

  test "shows the conversation, the tasks pane and the needs-you banner", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    assert has_element?(view, "#pane-header h1", "Everything")
    assert has_element?(view, "#nav-everything[aria-current=page]")
    assert has_element?(view, "#conversation li", "Overnight")
    assert has_element?(view, "#side #tasks")
    assert has_element?(view, "#tasks [data-provider]")
    assert has_element?(view, "#needs-you-banner", "3 things need you")
    assert has_element?(view, "#nav-owners", "banco")
  end

  test "a fake event pushed on PubSub appears without a reload", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    {:ok, %{"message" => m}} =
      Conversation.post(%{"from" => "leader", "text" => "pushed message"})

    assert has_element?(view, "##{dom_id("message", m["id"])}", "pushed message")

    {:ok, t} = Tasks.push(%{"title" => "pushed task", "state" => "working", "provider" => "x"})
    assert has_element?(view, "##{dom_id("tasks", t["id"])}", "pushed task")

    {:ok, _} = Attention.push(%{"from" => "fio", "question" => "pushed?", "options" => ["yes"]})
    assert has_element?(view, "#needs-you-banner", "4 things need you")
    assert has_element?(view, "#nav-needs_you [data-count]", "4")
  end

  test "a task that needs input raises an ask, live", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    {:ok, _} =
      Tasks.push(%{
        "title" => "stuck",
        "state" => "needs_input",
        "owner" => "banco",
        "question" => "Which branch?",
        "options" => ["main", "dev"]
      })

    assert has_element?(view, "#needs-you-banner", "4 things need you")
  end

  test "the composer posts to the conversation", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    view |> form("#composer", message: %{text: "from the screen"}) |> render_change()
    view |> form("#composer", message: %{text: "from the screen"}) |> render_submit()
    assert has_element?(view, "#conversation li", "from the screen")
    # The draft is cleared after a post.
    assert has_element?(view, "#composer-text[value='']")
  end

  test "an empty post shows an error instead of being dropped", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    html = view |> form("#composer", message: %{text: "   "}) |> render_submit()
    assert html =~ "text is empty"
  end

  test "task filters narrow the list", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    view |> element("#tasks-filter-ready_for_review") |> render_click()
    assert has_element?(view, "#tasks [data-status=ready_for_review]")
    refute has_element?(view, "#tasks [data-status=working]")
    assert has_element?(view, "#tasks-filter-ready_for_review[aria-pressed=true]")
  end

  test "on the phone, the tasks pane is a second view of the main pane", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    assert has_element?(view, "#pane-conversation[aria-pressed=true]")
    assert has_element?(view, "#tasks-phone")

    assert has_element?(view, "#tasks-phone-wrap.hidden")
    refute has_element?(view, "#conversation-pane.max-lg\\:hidden")

    view |> element("#pane-tasks") |> render_click()
    assert has_element?(view, "#pane-tasks[aria-pressed=true]")
    refute has_element?(view, "#tasks-phone-wrap.hidden")
    assert has_element?(view, "#conversation-pane.max-lg\\:hidden")
  end
end
