defmodule FioWeb.PageControllerTest do
  use FioWeb.ConnCase

  test "GET /", %{conn: conn} do
    conn = get(conn, ~p"/")
    assert html_response(conn, 200) =~ "A fio 2 node"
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
