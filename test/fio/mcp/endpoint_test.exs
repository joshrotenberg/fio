defmodule Fio.MCP.EndpointTest do
  use Fio.MCPCase, async: true

  test "nodes_self answers over MCP with the shared result shape" do
    sc = "nodes_self" |> call_tool() |> payload!()

    assert sc["ok"] == true
    assert sc["name"] == "test-node"
    assert sc["access"] == "admin"
    assert "nodes" in sc["facilities"]
  end
end
