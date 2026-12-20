defmodule FioWeb.NeedsYouLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest
  import FioWeb.Components, only: [dom_id: 2]

  alias Fio.Attention
  alias Fio.Attention.{Feeds, Item}
  alias Fio.MCP.Gate
  alias Fio.Repo
  alias FioWeb.Sources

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

      assert local_conn()
             |> put_req_header("origin", "http://localhost:4002")
             |> get(~p"/needs-you")
             |> html_response(200)
    end

    test "a non-loopback Host cannot load the page", %{conn: conn} do
      conn = %{conn | host: "evil.example"} |> get(~p"/needs-you")
      assert conn.status == 403
    end
  end

  describe "read-only boundary" do
    test "PHX_HOST, or any allowed Host beyond loopback, makes the screens read-only" do
      refute Sources.read_only?()

      System.put_env("PHX_HOST", "fio.example.com")
      assert Sources.read_only?()
      System.delete_env("PHX_HOST")

      state = Fio.MCP.state()

      :persistent_term.put(Fio.MCP, %{
        state
        | allowed_hosts: state.allowed_hosts ++ ["fio.example.com"]
      })

      on_exit(fn -> :persistent_term.put(Fio.MCP, state) end)
      assert Sources.read_only?()
    end

    test "loopback names" do
      for h <- ~w(localhost localhost:4747 127.0.0.1:4747 127.1.2.3 [::1]:4747),
          do: assert(Sources.loopback_host?(h), h)

      for h <- ~w(fio.example.com 10.0.0.1:4747 [::2] 0.0.0.0),
          do: refute(Sources.loopback_host?(h), h)
    end

    test "the composer cannot post while read-only", %{conn: conn} do
      Application.put_env(:fio, :screens_read_only, true)
      on_exit(fn -> Application.delete_env(:fio, :screens_read_only) end)
      {:ok, view, _html} = live(conn, ~p"/")
      assert has_element?(view, "#composer-text[disabled]")

      assert render_submit(view, "post", %{"message" => %{"text" => "zz-read-only-post"}}) =~
               "read-only"

      refute has_element?(view, "#conversation li", "zz-read-only-post")
    end
  end

  test "a gate shows its risk; a free-text answer is bounded", %{conn: conn} do
    {_ask, free, gate} = seed!()
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    assert has_element?(view, "##{dom_id("item", gate["id"])} [data-risk]", "low")

    html =
      render_submit(view, "answer_text", %{
        "item_id" => free["id"],
        "answer" => String.duplicate("x", 5000)
      })

    assert html =~ "at most 4096"

    assert render_submit(view, "answer_text", %{"item_id" => free["id"], "answer" => ["x"]}) =~
             "at most"

    assert %Item{state: "open"} = item(free["id"])
  end

  describe "the LiveView socket's Origin check" do
    test "socket_origin? takes the node and allowed hosts, and refuses the rest" do
      assert Gate.socket_origin?(URI.parse("http://localhost:4002"))
      assert Gate.socket_origin?(URI.parse("http://127.0.0.1:4002"))
      refute Gate.socket_origin?(URI.parse("https://evil.example"))
      refute Gate.socket_origin?(URI.parse("http://localhost:9999"))
      refute Gate.socket_origin?(URI.parse("http://u:p@localhost:4002"))
      refute Gate.socket_origin?(URI.parse("http://localhost:4002/x"))
    end

    test "longpoll and websocket refuse a foreign Origin" do
      lp = fn origin ->
        local_conn()
        |> put_req_header("origin", origin)
        |> get("/live/longpoll")
        |> json_response(200)
      end

      # Longpoll answers 200 with the status in the body.
      assert %{"status" => 403} = lp.("https://evil.example")
      assert %{"status" => 410} = lp.("http://localhost:4002")

      ws =
        local_conn()
        |> put_req_header("origin", "https://evil.example")
        |> get("/live/websocket")

      assert ws.status == 403

      # Its own origin passes the check (and fails later: no upgrade here).
      own =
        local_conn()
        |> put_req_header("origin", "http://localhost:4002")
        |> get("/live/websocket")

      assert own.status != 403
    end
  end

  test "the screens' Origin must match the scheme and be well formed", %{conn: conn} do
    for origin <- [
          "https://localhost:4002",
          "http://localhost:4002/x",
          "null",
          "http://u@localhost:4002"
        ] do
      assert (conn |> put_req_header("origin", origin) |> get(~p"/needs-you")).status == 403,
             origin
    end
  end

  test "every answer path checks type and bytes", %{conn: conn} do
    {_ask, free, _gate} = seed!()
    {:ok, view, _html} = live(conn, ~p"/needs-you")
    big = String.duplicate("x", 5000)

    # The option button's event, sent for an optionless ask.
    assert render_click(view, "answer", %{"id" => free["id"], "answer" => big}) =~ "at most 4096"

    assert render_click(view, "answer", %{"id" => free["id"], "answer" => %{"a" => 1}}) =~
             "at most"

    assert %Item{state: "open"} = item(free["id"])

    # The facility itself counts bytes: 4096 characters of two bytes each.
    wide = String.duplicate("é", 4096)

    assert {:error, :invalid_input, _} =
             Attention.answer(%{"id" => free["id"], "answer" => wide}, @admin)

    assert {:error, :invalid_input, _} =
             Attention.answer(%{"id" => free["id"], "answer" => 42}, @admin)
  end

  test "the composer checks read-only when it posts, not only at mount", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")
    refute has_element?(view, "#composer-text[disabled]")
    Application.put_env(:fio, :screens_read_only, true)
    on_exit(fn -> Application.delete_env(:fio, :screens_read_only) end)
    assert render_submit(view, "post", %{"message" => %{"text" => "zz-late"}}) =~ "read-only"
    refute has_element?(view, "#conversation li", "zz-late")
    assert has_element?(view, "#composer-text[disabled]")
  end
end
