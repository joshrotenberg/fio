defmodule FioWeb.EverythingLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest
  import FioWeb.Components, only: [dom_id: 2]

  alias Fio.Fake.{Conversation, Store}

  @admin %{"access" => "admin", "principal" => ""}

  setup do
    Store.reset()
    on_exit(&Store.reset/0)
  end

  defp ask!(question) do
    {:ok, _} = Fio.Attention.ask(%{"question" => question, "options" => ["yes"]}, @admin)
  end

  defp task!(title) do
    {:ok, %{"task" => task}} =
      Fio.Tasks.start(%{"title" => title, "prompt" => "x", "persona" => "claude-builder"}, @admin)

    task
  end

  test "shows the conversation, the tasks pane and the needs-you banner", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    assert has_element?(view, "#pane-header h1", "Everything")
    assert has_element?(view, "#nav-everything[aria-current=page]")
    assert has_element?(view, "#conversation li", "Overnight")
    assert has_element?(view, "#side #tasks")
    refute has_element?(view, "#needs-you-banner")
  end

  test "the banner and the nav count real Attention items; owners show their signal",
       %{conn: conn} do
    {:ok, %{"owner" => _}} =
      Fio.Owners.create(
        %{
          "name" => "banco",
          "kind" => "topic",
          "subject" => "s",
          "persona" => "claude-builder"
        },
        @admin
      )

    ask!("one?")
    ask!("two?")
    {:ok, view, _html} = live(conn, ~p"/")
    assert has_element?(view, "#needs-you-banner", "2 things need you")
    assert has_element?(view, "#nav-owners", "banco")
    assert has_element?(view, "#nav-owners [data-status=quiet]")
  end

  test "a fake event pushed on PubSub appears without a reload", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    {:ok, %{"message" => m}} =
      Conversation.post(%{"from" => "leader", "text" => "pushed message"})

    assert has_element?(view, "##{dom_id("message", m["id"])}", "pushed message")

    t = task!("a real task")

    assert has_element?(
             view,
             "##{dom_id("tasks", Fio.Node.id("task", t["task_id"]))}",
             "a real task"
           )

    ask!("pushed?")
    assert has_element?(view, "#needs-you-banner", "1 thing needs you")
    assert has_element?(view, "#nav-needs_you [data-count]", "1")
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
    t = task!("a task")
    row = "#tasks ##{dom_id("tasks", Fio.Node.id("task", t["task_id"]))}"
    {:ok, %{"task" => %{"state" => state}}} = Fio.Tasks.get(%{"task_id" => t["task_id"]}, @admin)
    # A filter for another state than the task's.
    other = Enum.find(~w(ready_for_review working needs_input), &(&1 != state))
    {:ok, view, _html} = live(conn, ~p"/")
    assert has_element?(view, row)
    view |> element("#tasks-filter-#{other}") |> render_click()
    refute has_element?(view, row)
    assert has_element?(view, "#tasks-filter-#{other}[aria-pressed=true]")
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
