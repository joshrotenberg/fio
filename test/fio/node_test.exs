defmodule Fio.NodeTest do
  use ExUnit.Case, async: true

  doctest Fio.Node

  test "ids carry the node name and round-trip" do
    id = Fio.Node.id("event", 42)
    assert id == "test-node/event/42"

    assert Fio.Node.parse_id(id) ==
             {:ok, %{"node" => "test-node", "kind" => "event", "local" => "42"}}

    assert Fio.Node.parse_id("nope") == :error
    assert Fio.Node.parse_id("Bad Node/owner/x") == :error
  end

  test "node names are lower case letters, digits and inner dashes" do
    assert Fio.Node.valid_name?("sprite-1")
    refute Fio.Node.valid_name?("Sprite")
    refute Fio.Node.valid_name?("-x")
    refute Fio.Node.valid_name?("a/b")
    refute Fio.Node.valid_name?(nil)
    refute Fio.Node.valid_name?("laptop\n")
  end
end
