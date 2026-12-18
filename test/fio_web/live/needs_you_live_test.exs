defmodule FioWeb.NeedsYouLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest
  import FioWeb.Components, only: [dom_id: 2]

  alias Fio.Fake.{Attention, Store}

  setup do
    Store.reset()
    on_exit(&Store.reset/0)
  end

  test "lists questions before approvals, with answers and what happens if unanswered",
       %{conn: conn} do
    {:ok, view, html} = live(conn, ~p"/needs-you")

    {:ok, %{"items" => [ask, ask2, gate]}} = Attention.list(%{})
    assert ask["kind"] == "ask" and ask2["kind"] == "ask" and gate["kind"] == "gate"
    assert ask["at"] <= ask2["at"]

    doc = LazyHTML.from_document(html)
    ids = doc |> LazyHTML.query("article") |> Enum.map(&(&1 |> LazyHTML.attribute("id") |> hd()))
    assert ids == Enum.map([ask, ask2, gate], &dom_id("item", &1["id"]))

    assert has_element?(
             view,
             "##{dom_id("item", ask["id"])} button.btn-neutral",
             hd(ask["options"])
           )

    assert has_element?(view, "##{dom_id("item", gate["id"])} button", "Approve")
    assert has_element?(view, "##{dom_id("item", gate["id"])} p", "If you don't answer")
    assert has_element?(view, "#pane-header h1", "3")
  end

  test "answering and approving close items, live", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    {:ok, %{"items" => [ask, ask2, gate]}} = Attention.list(%{})

    view
    |> element("##{dom_id("item", ask["id"])} button", hd(ask["options"]))
    |> render_click()

    refute has_element?(view, "##{dom_id("item", ask["id"])}")
    view |> element("##{dom_id("item", gate["id"])} button", "Approve") |> render_click()
    refute has_element?(view, "##{dom_id("item", gate["id"])}")
    assert has_element?(view, "#nav-needs_you [data-count]", "1")

    view
    |> element("##{dom_id("item", ask2["id"])} button", hd(ask2["options"]))
    |> render_click()

    assert has_element?(view, "#needs-you-empty")
    refute has_element?(view, "#nav-needs_you [data-count]")
  end

  test "a fake ask pushed on PubSub appears without a reload", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")

    {:ok, item} =
      Attention.push(%{
        "from" => "banco",
        "question" => "Release?",
        "options" => ["Release", "Wait"]
      })

    assert has_element?(view, "##{dom_id("item", item["id"])}", "Release?")
  end

  test "an item closed elsewhere disappears, and acting on it shows the error", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    {:ok, %{"items" => [_ask, _ask2, gate]}} = Attention.list(%{})

    {:ok, _} = Attention.approve(%{"id" => gate["id"]})
    refute has_element?(view, "##{dom_id("item", gate["id"])}")
    assert render_click(view, "reject", %{"id" => gate["id"]}) =~ "already closed"
  end

  test "recent activity comes from the Activity facility", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    {:ok, event} = Fio.Activity.append(%{facility: "test", kind: "note", summary: "handled it"})
    assert has_element?(view, "#recent-#{event["seq"]}", "handled it")
  end
end
