defmodule FioWeb.ActivityLiveTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest

  alias Fio.Fake.{Attention, Store}

  test "shows the tail and appends new events live", %{conn: conn} do
    {:ok, _} = Fio.Activity.append(%{facility: "test", kind: "note", summary: "before mount"})

    {:ok, view, html} = live(conn, ~p"/activity")
    assert html =~ "before mount"
    assert html =~ "node test-node"

    {:ok, event} = Fio.Activity.append(%{facility: "test", kind: "note", summary: "after mount"})
    assert render(view) =~ "after mount"
    assert has_element?(view, "#event-#{event["seq"]}")
  end

  test "an Attention change keeps the page alive and updates the nav count", %{conn: conn} do
    Store.reset()
    on_exit(&Store.reset/0)
    {:ok, view, _html} = live(conn, ~p"/activity")
    {:ok, _} = Attention.push(%{"from" => "x", "question" => "Q?", "options" => ["a"]})
    assert has_element?(view, "#nav-needs_you [data-count]", "4")
  end

  test "an MCP tool call shows up on the page", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/activity")
    Fio.MCPCase.call_tool("nodes_self")
    assert render(view) =~ "nodes_self by admin: ok"
  end

  test "Phoenix and LiveView JS are served from the hex packages", %{conn: conn} do
    for path <- [
          "/vendor/phoenix/phoenix.min.js",
          "/vendor/phoenix_live_view/phoenix_live_view.min.js"
        ] do
      assert conn |> get(path) |> response(200) =~ "Phoenix", path
    end
  end
end
