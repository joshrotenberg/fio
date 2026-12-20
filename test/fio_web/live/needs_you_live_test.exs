defmodule FioWeb.NeedsYouLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest
  import FioWeb.Components, only: [dom_id: 2]

  alias Fio.Attention
  alias Fio.Attention.{Feeds, Item}
  alias Fio.Repo

  @admin %{"access" => "admin", "principal" => ""}

  defp raise!(args) do
    {:ok, %{"item" => item}} = Attention.ask(args, @admin)
    item
  end

  defp item(id), do: Repo.get!(Item, List.last(String.split(id, "/")))

  defp seed! do
    ask = raise!(%{"question" => "Release?", "options" => ["Release", "Wait"]})
    free = raise!(%{"question" => "What name?", "if_unanswered" => "it waits"})
    gate = raise!(%{"kind" => "gate", "action" => "merge #1", "risk" => "low"})
    {ask, free, gate}
  end

  test "lists questions before approvals and alerts, from the real Attention", %{conn: conn} do
    gate = raise!(%{"kind" => "gate", "action" => "merge #1", "risk" => "low"})
    Feeds.mirror_failed("repo", "push failed")
    ask = raise!(%{"question" => "Release?", "options" => ["Release", "Wait"]})
    {:ok, view, html} = live(conn, ~p"/needs-you")

    doc = LazyHTML.from_document(html)
    ids = doc |> LazyHTML.query("article") |> Enum.map(&(&1 |> LazyHTML.attribute("id") |> hd()))
    assert [a, g, _alert] = ids
    assert a == dom_id("item", ask["id"]) and g == dom_id("item", gate["id"])

    assert has_element?(view, "##{dom_id("item", ask["id"])} button.btn-neutral", "Release")
    assert has_element?(view, "##{dom_id("item", gate["id"])} button", "Approve")
    assert has_element?(view, "article button", "Dismiss")
    assert has_element?(view, "#pane-header h1", "3")
  end

  test "answering, the free-text field and approving settle items as the screen", %{conn: conn} do
    {ask, free, gate} = seed!()
    {:ok, view, _html} = live(conn, ~p"/needs-you")

    view |> element("##{dom_id("item", ask["id"])} button", "Release") |> render_click()
    refute has_element?(view, "##{dom_id("item", ask["id"])}")
    assert %Item{state: "answered", answer: "Release", decided_by: "screen"} = item(ask["id"])

    assert has_element?(view, "##{dom_id("item", free["id"])} p", "If you don't answer")

    view
    |> form("##{dom_id("answer", free["id"])}", %{"answer" => "fio"})
    |> render_submit()

    assert %Item{state: "answered", answer: "fio"} = item(free["id"])

    view |> element("##{dom_id("item", gate["id"])} button", "Approve") |> render_click()
    assert %Item{state: "approved", decided_by: "screen"} = item(gate["id"])
    assert has_element?(view, "#needs-you-empty")
    refute has_element?(view, "#nav-needs_you [data-count]")
  end

  test "an item raised elsewhere appears without a reload", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    item = raise!(%{"question" => "Pushed?", "options" => ["yes"]})
    assert has_element?(view, "##{dom_id("item", item["id"])}", "Pushed?")
  end

  test "an item settled elsewhere disappears, and acting on it shows the error", %{conn: conn} do
    {_ask, _free, gate} = seed!()
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    {:ok, _} = Attention.approve(%{"id" => gate["id"]}, @admin)
    refute has_element?(view, "##{dom_id("item", gate["id"])}")
    assert render_click(view, "reject", %{"id" => gate["id"]}) =~ "already approved"
  end

  test "read-only: no controls, and a crafted settle is refused", %{conn: conn} do
    Application.put_env(:fio, :screens_read_only, true)
    on_exit(fn -> Application.delete_env(:fio, :screens_read_only) end)
    {ask, _free, gate} = seed!()
    {:ok, view, _html} = live(conn, ~p"/needs-you")

    assert has_element?(view, "#read-only")
    refute has_element?(view, "article button")
    refute has_element?(view, "article form")
    assert render_click(view, "approve", %{"id" => gate["id"]}) =~ "read-only"
    render_click(view, "answer", %{"id" => ask["id"], "answer" => "Release"})
    assert %Item{state: "open"} = item(ask["id"])
  end

  test "recent activity comes from the Activity facility", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    {:ok, event} = Fio.Activity.append(%{facility: "test", kind: "note", summary: "handled it"})
    assert has_element?(view, "#recent-#{event["seq"]}", "handled it")
  end

  describe "Host and Origin" do
    test "a foreign Origin cannot load the page", %{conn: conn} do
      conn = conn |> put_req_header("origin", "https://evil.example") |> get(~p"/needs-you")
      assert conn.status == 403
    end

    test "the node's own Origin and no Origin load it", %{conn: conn} do
      assert conn |> get(~p"/needs-you") |> html_response(200)

      assert build_conn()
             |> put_req_header("origin", "http://" <> conn.host)
             |> get(~p"/needs-you")
             |> html_response(200)
    end

    test "a non-loopback Host cannot load the page", %{conn: conn} do
      conn = %{conn | host: "evil.example"} |> get(~p"/needs-you")
      assert conn.status == 403
    end
  end
end
