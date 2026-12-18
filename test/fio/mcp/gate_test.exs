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
    assert status([bearer()]) == 403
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

  test "Host is checked before the token" do
    assert status([{"host", "evil.example:4002"}]) == 403
  end

  test "other paths are not touched" do
    conn = Phoenix.ConnTest.dispatch(Phoenix.ConnTest.build_conn(), FioWeb.Endpoint, :get, "/")
    assert conn.status == 200
  end
end
