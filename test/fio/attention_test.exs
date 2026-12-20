defmodule Fio.AttentionTest do
  use Fio.MCPCase

  alias Fio.Context.Keys

  defp p(name, args \\ %{}, opts \\ []), do: payload!(call_tool(name, args, opts))
  defp code(name, args, opts \\ []), do: get_in(p(name, args, opts), ["error", "code"])
  defp owner(key), do: [access: :scoped, context_key: key]

  defp ask!(args, opts \\ []), do: p("attention_ask", args, opts)["item"]

  test "an owner raises an ask; admin answers it; the owner reads the outcome" do
    key = Keys.issue("owner", "alpha")
    :ok = Fio.Attention.subscribe()

    item =
      ask!(
        %{
          "question" => "Which colour?",
          "options" => ["red", "blue"],
          "context" => "the button",
          "if_unanswered" => "it waits",
          # Ignored: from comes from the key.
          "from" => "owner/someone-else"
        },
        owner(key)
      )

    assert %{
             "kind" => "ask",
             "from" => "owner/alpha",
             "state" => "open",
             "options" => ["red", "blue"]
           } =
             item

    assert_receive {:attention, %{"change" => "open"}}

    assert code("attention_answer", %{"id" => item["id"], "answer" => "green"}) == "invalid_input"

    assert %{"item" => %{"state" => "answered", "answer" => "blue", "decided_by" => "admin"}} =
             p("attention_answer", %{"id" => item["id"], "answer" => "blue"})

    assert %{"items" => []} = p("attention_list", %{}, owner(key))

    assert %{"items" => [%{"answer" => "blue", "state" => "answered"}]} =
             p("attention_list", %{"state" => "settled"}, owner(key))

    # A rotation issues a new key; the outcome is still the owner's.
    key2 = Keys.issue("owner", "alpha")
    assert %{"items" => [_]} = p("attention_list", %{"state" => "settled"}, owner(key2))
  end

  test "an ask without options takes a free-text answer" do
    item = ask!(%{"question" => "What should the title be?"})
    assert item["options"] == []
    assert code("attention_answer", %{"id" => item["id"], "answer" => "  "}) == "invalid_input"

    assert %{"item" => %{"answer" => "Anything clear"}} =
             p("attention_answer", %{"id" => item["id"], "answer" => "Anything clear"})
  end

  test "gates are approved or rejected, and the wrong verb is a conflict" do
    key = Keys.issue("owner", "beta")
    g1 = ask!(%{"kind" => "gate", "action" => "merge PR 1", "risk" => "low"}, owner(key))

    g2 =
      ask!(%{"kind" => "gate", "action" => "delete the branch", "risk" => "medium"}, owner(key))

    a = ask!(%{"question" => "ok?"})

    assert code("attention_answer", %{"id" => g1["id"], "answer" => "yes"}) == "conflict"
    assert code("attention_approve", %{"id" => a["id"]}) == "conflict"

    assert %{"item" => %{"state" => "approved"}} = p("attention_approve", %{"id" => g1["id"]})

    assert %{"item" => %{"state" => "rejected", "reason" => "not now"}} =
             p("attention_reject", %{"id" => g2["id"], "reason" => "not now"})

    assert code("attention_approve", %{"id" => g1["id"]}) == "conflict"

    settled = p("attention_list", %{"state" => "settled"}, owner(key))["items"]
    assert Enum.map(settled, & &1["state"]) == ["rejected", "approved"]
  end

  test "open items: questions before approvals, oldest first; owners see only their own" do
    k1 = Keys.issue("owner", "one")
    k2 = Keys.issue("owner", "two")
    g = ask!(%{"kind" => "gate", "action" => "first raised", "risk" => "low"}, owner(k1))
    q1 = ask!(%{"question" => "second raised"}, owner(k2))
    q2 = ask!(%{"question" => "third raised"}, owner(k1))

    assert Enum.map(p("attention_list")["items"], & &1["id"]) == [q1["id"], q2["id"], g["id"]]

    assert Enum.map(p("attention_list", %{}, owner(k1))["items"], & &1["id"]) == [
             q2["id"],
             g["id"]
           ]

    assert Enum.map(p("attention_list", %{"kind" => "gate"})["items"], & &1["id"]) == [g["id"]]
    # The limit applies after the kind order: the oldest item is a gate.
    assert Enum.map(p("attention_list", %{"limit" => 1})["items"], & &1["id"]) == [q1["id"]]
  end

  test "only admins settle; scoped and runner callers cannot, and need a key to raise" do
    key = Keys.issue("owner", "gamma")
    item = ask!(%{"question" => "mine?"}, owner(key))

    for tool <- ~w(attention_answer attention_dismiss attention_approve attention_reject) do
      args = %{"id" => item["id"], "answer" => "x"}
      assert code(tool, args, owner(key)) == "forbidden"
      assert code(tool, args, access: :runner) == "forbidden"
    end

    assert code("attention_ask", %{"question" => "q"}, access: :scoped) == "forbidden"

    assert code("attention_ask", %{"question" => "q"},
             access: {:principal, "owner-a"},
             context_key: key
           ) == "forbidden"

    assert code("attention_list", %{}, access: {:principal, "owner-a"}, context_key: key) ==
             "forbidden"

    assert code("attention_ask", %{"question" => "q"}, access: :runner) == "forbidden"
    tkey = Keys.issue("task", "t1")
    assert code("attention_list", %{}, owner(tkey)) == "forbidden"
  end

  test "dismiss closes an item, and every raise and settle is in Activity" do
    item = ask!(%{"question" => "dismiss me"})
    assert %{"item" => %{"state" => "dismissed"}} = p("attention_dismiss", %{"id" => item["id"]})
    assert code("attention_dismiss", %{"id" => item["id"]}) == "conflict"
    assert code("attention_dismiss", %{"id" => "atn_nope"}) == "not_found"

    kinds =
      Fio.Repo.all(Fio.Activity.Event)
      |> Enum.filter(&(&1.facility == "attention" and &1.kind != "tool_call"))
      |> Enum.map(& &1.kind)

    assert kinds == ["attention_raised", "attention_settled"]
  end

  test "events carry metadata only, never the question or the answer" do
    item = ask!(%{"question" => "secret plan details?", "options" => ["the hidden answer"]})
    p("attention_answer", %{"id" => item["id"], "answer" => "the hidden answer"})

    for e <- Fio.Repo.all(Fio.Activity.Event), e.facility == "attention" do
      refute e.summary =~ "secret plan"
      refute e.summary =~ "hidden answer"
    end
  end

  test "attention_ask is idempotent per caller and key" do
    key = Keys.issue("owner", "idem")
    args = %{"question" => "once?", "idempotency_key" => "k1"}
    first = ask!(args, owner(key))
    assert ask!(args, owner(key))["id"] == first["id"]
    assert length(p("attention_list")["items"]) == 1

    assert code("attention_ask", %{args | "question" => "twice?"}, owner(key)) == "conflict"
    # The same key from another caller is its own request.
    refute ask!(args)["id"] == first["id"]
  end

  test "input is checked" do
    assert code("attention_ask", %{}) == "invalid_input"
    assert code("attention_ask", %{"kind" => "gate"}) == "invalid_input"
    assert code("attention_ask", %{"kind" => "gate", "action" => "merge"}) == "invalid_input"
    assert code("attention_ask", %{"question" => "q", "options" => ["a", "a"]}) == "invalid_input"
    assert code("attention_ask", %{"question" => String.duplicate("x", 5000)}) == "invalid_input"
  end

  test "Codex owners have attention_ask and attention_list on their allow list" do
    overrides =
      Application.get_env(:fio, Fio.Agents)[:connect]["codex"]["scoped"]["append"][
        "config_overrides"
      ]

    [enabled] = Enum.filter(overrides, &String.starts_with?(&1, "mcp_servers.fio.enabled_tools="))
    tools = enabled |> String.split("=", parts: 2) |> List.last() |> JSON.decode!()
    assert "attention_ask" in tools and "attention_list" in tools
    refute "attention_answer" in tools
  end
end
