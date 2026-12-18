defmodule Fio.ActivityTest do
  use Fio.MCPCase

  alias Fio.Activity

  test "append stores an event in the design's shape and broadcasts it" do
    :ok = Activity.subscribe()

    {:ok, event} = Activity.append(%{facility: "test", kind: "note", summary: "hello", ref: "x"})

    assert %{
             "seq" => seq,
             "node" => "test-node",
             "facility" => "test",
             "kind" => "note",
             "subject" => nil,
             "summary" => "hello",
             "ref" => "x",
             "at" => at
           } = event

    assert is_integer(seq)
    assert {:ok, _, 0} = DateTime.from_iso8601(at)
    assert_receive {:activity, ^event}
  end

  test "append refuses an event without its required fields" do
    assert {:error, :invalid_input, msg} = Activity.append(%{facility: "test"})
    assert msg =~ "kind" and msg =~ "summary"
  end

  test "every tool call appends one tool_call event" do
    :ok = Activity.subscribe()
    call_tool("nodes_self", %{}, access: :runner)

    assert_receive {:activity,
                    %{"kind" => "tool_call", "facility" => "nodes", "subject" => "nodes_self"} = e}

    assert e["summary"] == "nodes_self by runner: ok"
    refute_receive {:activity, _}, 50
  end

  test "failed, forbidden and invalid calls are each recorded once with their code" do
    :ok = Activity.subscribe()

    call_tool("sample_find", %{"id" => "1"})
    assert_receive {:activity, %{"summary" => "sample_find by admin: not_found"}}

    call_tool("activity_tail", %{}, access: :runner)
    assert_receive {:activity, %{"summary" => "activity_tail by runner: forbidden"}}

    call_tool("activity_tail", %{"limit" => 0})
    assert_receive {:activity, %{"summary" => "activity_tail by admin: invalid_input"}}

    refute_receive {:activity, _}, 50
  end

  test "activity_tail returns the latest events oldest first, filtered by facility" do
    for n <- 1..3, do: Activity.append(%{facility: "tailtest", kind: "note", summary: "n#{n}"})

    %{"ok" => true, "events" => events} =
      "activity_tail" |> call_tool(%{"limit" => 2, "facility" => "tailtest"}) |> payload!()

    assert Enum.map(events, & &1["summary"]) == ["n2", "n3"]
  end

  test "activity_tail is admin only" do
    refute "activity_tail" in Enum.map(list_tools(:runner), & &1["name"])
    refute "activity_tail" in Enum.map(list_tools(:scoped), & &1["name"])
  end
end
