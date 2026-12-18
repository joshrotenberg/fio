defmodule FioWeb.PageControllerTest do
  use FioWeb.ConnCase

  test "GET /", %{conn: conn} do
    conn = get(conn, ~p"/")
    assert html_response(conn, 200) =~ "A fio 2 node"
  end
end
