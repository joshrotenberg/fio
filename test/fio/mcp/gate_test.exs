defmodule Fio.MCP.GateTest do
  use Fio.MCPCase, async: true

  defp status(headers), do: rpc("tools/list", %{}, headers: headers).status
  defp bearer(access \\ :admin), do: {"authorization", "Bearer " <> token(access)}

  test "each token is accepted" do
    for access <- [:admin, :scoped, :runner] do
      assert status([{"host", host()}, bearer(access)]) == 200
    end
  end

  test "Host must be one allowed host with the endpoint's port" do
    assert status([{"host", "evil.example:4002"}, bearer()]) == 403
    assert status([{"host", "localhost:9999"}, bearer()]) == 403
    assert status([{"host", "localhost"}, bearer()]) == 403
    # No Host header falls back to the routed authority: see the :authority test.
    assert status([{"host", host()}, {"host", host()}, bearer()]) == 403
    assert status([{"host", "127.0.0.1:4002"}, bearer()]) == 200
    assert status([{"host", "[::1]:4002"}, bearer()]) == 200
    assert status([{"host", "[0:0:0:0:0:0:0:1]:4002"}, bearer()]) == 403
    assert status([{"host", "LOCALHOST:4002"}, bearer()]) == 200
  end

  test "Origin, when sent, must be allowed" do
    assert status([{"host", host()}, {"origin", "http://evil.example"}, bearer()]) == 403
    assert status([{"host", host()}, {"origin", "http://localhost:4002"}, bearer()]) == 200

    assert status([
             {"host", host()},
             {"origin", "http://localhost:4002"},
             {"origin", "http://localhost:4002"},
             bearer()
           ]) == 403
  end

  test "a missing or wrong token is 401" do
    conn = rpc("tools/list", %{}, headers: [{"host", host()}])
    assert conn.status == 401
    assert Plug.Conn.get_resp_header(conn, "www-authenticate") == ["Bearer"]
    assert status([{"host", host()}, {"authorization", "Bearer nope"}]) == 401
    assert status([{"host", host()}, {"authorization", token(:admin)}]) == 401
  end

  test "the Host header must agree with the authority the server routed by" do
    conn =
      %{
        Phoenix.ConnTest.build_conn()
        | req_headers: [{"host", host()}, bearer()],
          host: "evil.example"
      }
      |> Plug.Conn.put_req_header("content-type", "application/json")
      |> Phoenix.ConnTest.dispatch(FioWeb.Endpoint, :post, "/mcp", "{}")

    assert conn.status == 403
  end

  test "with no Host header (HTTP/2 :authority), the routed authority is checked" do
    conn =
      %{Phoenix.ConnTest.build_conn() | req_headers: [bearer()], host: "localhost", port: 4002}
      |> Plug.Conn.put_req_header("content-type", "application/json")
      |> Plug.Conn.put_req_header("accept", "application/json, text/event-stream")
      |> Plug.Conn.put_req_header("mcp-protocol-version", "2025-11-25")
      |> Phoenix.ConnTest.dispatch(
        FioWeb.Endpoint,
        :post,
        "/mcp",
        ~s({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}})
      )

    assert conn.status == 200

    evil =
      %{Phoenix.ConnTest.build_conn() | req_headers: [bearer()], host: "evil.example", port: 4002}
      |> Plug.Conn.put_req_header("content-type", "application/json")

    assert Phoenix.ConnTest.dispatch(evil, FioWeb.Endpoint, :post, "/mcp", "{}").status == 403
  end

  test "Host is checked before the token" do
    assert status([{"host", "evil.example:4002"}]) == 403
  end

  test "screens get the same Host check" do
    conn =
      %{
        Phoenix.ConnTest.build_conn()
        | req_headers: [{"host", "evil.example:4002"}],
          host: "evil.example"
      }
      |> Phoenix.ConnTest.dispatch(FioWeb.Endpoint, :get, "/")

    assert conn.status == 403
  end

  test "other paths are not touched" do
    conn = Phoenix.ConnTest.dispatch(Phoenix.ConnTest.build_conn(), FioWeb.Endpoint, :get, "/")
    assert conn.status == 200
  end
end
