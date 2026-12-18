defmodule Fio.FakeTest do
  # The fake store is one process for the node, so these run alone.
  use ExUnit.Case, async: false

  alias Fio.Fake.{Attention, Conversation, Owners, Store, Tasks}

  setup do
    Store.reset()
    on_exit(&Store.reset/0)
  end

  describe "Attention" do
    test "lists open items, questions before approvals, oldest first" do
      {:ok, _} =
        Attention.push(%{
          "kind" => "gate",
          "from" => "x",
          "action" => "Deploy?",
          "at" => "2026-01-01T00:00:00Z"
        })

      {:ok, _} =
        Attention.push(%{
          "kind" => "ask",
          "from" => "x",
          "question" => "Old?",
          "options" => ["a"],
          "at" => "2026-01-01T00:00:00Z"
        })

      {:ok, %{"items" => items}} = Attention.list(%{})
      kinds = Enum.map(items, & &1["kind"])
      assert kinds == Enum.sort_by(kinds, &if(&1 == "ask", do: 0, else: 1))
      assert hd(items)["question"] == "Old?"

      for item <- items, do: assert(item["state"] == "open")
    end

    test "push broadcasts {:attention, change} on the attention topic" do
      :ok = Attention.subscribe()
      {:ok, item} = Attention.push(%{"from" => "x", "question" => "Q?", "options" => ["yes"]})
      assert_receive {:attention, %{"change" => "raised", "id" => id}}
      assert id == item["id"]
      assert item["kind"] == "ask" and item["state"] == "open" and is_binary(item["at"])
    end

    test "answer closes an ask with one of its options and broadcasts" do
      {:ok, ask} =
        Attention.push(%{"from" => "x", "question" => "Q?", "options" => ["yes", "no"]})

      :ok = Attention.subscribe()

      assert {:error, :invalid_input, _} =
               Attention.answer(%{"id" => ask["id"], "answer" => "maybe"})

      assert {:ok, %{"state" => "answered", "answer" => "no"}} =
               Attention.answer(%{"id" => ask["id"], "answer" => "no"})

      assert_receive {:attention, %{"change" => "answered"}}

      {:ok, %{"items" => items}} = Attention.list(%{})
      refute Enum.any?(items, &(&1["id"] == ask["id"]))

      assert {:error, :invalid_input, _} =
               Attention.answer(%{"id" => ask["id"], "answer" => "no"})
    end

    test "approve and reject decide gates only; unknown ids are not_found" do
      {:ok, gate} = Attention.push(%{"kind" => "gate", "from" => "x", "action" => "Merge?"})
      {:ok, ask} = Attention.push(%{"from" => "x", "question" => "Q?", "options" => ["a"]})

      assert {:error, :invalid_input, _} = Attention.approve(%{"id" => ask["id"]})

      assert {:error, :invalid_input, _} =
               Attention.answer(%{"id" => gate["id"], "answer" => "a"})

      assert {:ok, %{"state" => "approved", "decided_by" => "you"}} =
               Attention.approve(%{"id" => gate["id"]})

      assert {:error, :not_found, _} = Attention.reject(%{"id" => "nope"})
      assert {:ok, %{"state" => "dismissed"}} = Attention.dismiss(%{"id" => ask["id"]})
    end
  end

  test "Attention: concurrent decisions on one gate, exactly one wins" do
    {:ok, gate} = Attention.push(%{"kind" => "gate", "from" => "x", "action" => "Merge?"})

    results =
      1..20
      |> Task.async_stream(fn i ->
        if rem(i, 2) == 0,
          do: Attention.approve(%{"id" => gate["id"]}),
          else: Attention.reject(%{"id" => gate["id"]})
      end)
      |> Enum.map(fn {:ok, result} -> result end)

    assert Enum.count(results, &match?({:ok, _}, &1)) == 1
  end

  test "Tasks: a task arriving in needs_input with a question raises an ask" do
    {:ok, _} =
      Tasks.push(%{
        "title" => "stuck",
        "state" => "needs_input",
        "owner" => "banco",
        "question" => "Which branch?"
      })

    {:ok, %{"items" => items}} = Attention.list(%{})
    assert Enum.any?(items, &(&1["question"] == "Which branch?" and &1["from"] == "banco"))
  end

  test "Tasks: list filters by state, newest first; push broadcasts" do
    {:ok, old} =
      Tasks.push(%{
        "title" => "Old",
        "state" => "done",
        "provider" => "x",
        "at" => "2000-01-01T00:00:00Z"
      })

    {:ok, %{"tasks" => all}} = Tasks.list(%{})
    assert List.last(all)["id"] == old["id"]
    for t <- all, do: assert(is_binary(t["provider"]))

    {:ok, %{"tasks" => working}} = Tasks.list(%{"state" => "working"})
    assert working != [] and Enum.all?(working, &(&1["state"] == "working"))

    :ok = Tasks.subscribe()

    {:ok, task} =
      Tasks.push(%{"title" => "New", "state" => "working", "provider" => "any-backend"})

    assert_receive {:tasks, %{"id" => id}}
    assert id == task["id"]
  end

  test "Conversation: post appends from you and broadcasts; empty text is refused" do
    :ok = Conversation.subscribe()
    assert {:error, :invalid_input, _} = Conversation.post(%{"text" => "  "})
    {:ok, %{"message" => m}} = Conversation.post(%{"text" => "hello"})
    assert m["from"] == "you"
    assert_receive {:conversation, %{"change" => "posted"}}
    {:ok, %{"messages" => messages}} = Conversation.list(%{})
    assert List.last(messages)["id"] == m["id"]
  end

  test "Owners: ids carry the node name" do
    {:ok, %{"owners" => owners}} = Owners.list(%{})
    for o <- owners, do: assert(String.starts_with?(o["id"], Fio.Node.name() <> "/owner/"))
  end
end
