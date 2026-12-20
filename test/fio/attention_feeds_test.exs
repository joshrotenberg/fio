defmodule Fio.AttentionFeedsTest do
  use Fio.MCPCase

  import Ecto.Query

  alias Fio.Activity.Event
  alias Fio.Agents.Runtime
  alias Fio.Attention.{Feeds, Item, Reconciler}
  alias Fio.Context.Keys
  alias Fio.Repo
  alias Fio.Test.FakeAgentBackend

  defp p(name, args \\ %{}, opts \\ []), do: payload!(call_tool(name, args, opts))
  defp code(name, args, opts \\ []), do: get_in(p(name, args, opts), ["error", "code"])

  defp owner! do
    name = "feed-#{System.unique_integer([:positive])}"

    %{"ok" => true} =
      p("owners_create", %{
        "name" => name,
        "kind" => "topic",
        "subject" => "a topic",
        "persona" => "claude-builder"
      })

    name
  end

  defp start!(owner) do
    %{"task" => task} =
      p("tasks_start", %{
        "title" => "a task",
        "prompt" => "x",
        "persona" => "claude-builder",
        "owner" => owner
      })

    wait_until(fn -> job(task["job"])["status"] in ~w(completed failed cancelled) end)
    task
  end

  defp job(id) do
    {:ok, job} = GenAgentServer.get_job(id, server: Runtime.server())
    job
  end

  defp report_key(task) do
    marker = "This work is task #{task["task_id"]}."

    FakeAgentBackend.table()
    |> :ets.tab2list()
    |> Enum.flat_map(fn {_sid, prompts} -> prompts end)
    |> Enum.filter(&String.contains?(&1, marker))
    |> Enum.find_value(fn prompt ->
      case Regex.run(~r/report_key "([^"]+)"/, prompt) do
        [_, key] -> key
        nil -> nil
      end
    end)
  end

  defp ask!(task, question, options \\ []) do
    %{"task" => %{"state" => "needs_input"}} =
      p(
        "tasks_update",
        %{
          "task_id" => task["task_id"],
          "report_key" => report_key(task),
          "state" => "needs_input",
          "question" => question,
          "options" => options
        },
        access: :runner
      )
  end

  defp task_items(task, state \\ "open") do
    p("attention_list", %{"state" => state})["items"]
    |> Enum.filter(&(&1["source"] == "task" and &1["subject"] == task["task_id"]))
  end

  defp signal(owner), do: p("owners_get", %{"name" => owner})["owner"]["signal"]

  test "a task's question is an ask; attention_answer resumes the task, and the signal follows" do
    owner = owner!()
    task = start!(owner)
    assert signal(owner) == "quiet"

    ask!(task, "Which colour?", ["red", "blue"])

    assert [
             %{"kind" => "ask", "question" => "Which colour?", "options" => ["red", "blue"]} =
               item
           ] =
             task_items(task)

    assert item["owner"] == owner
    assert signal(owner) == "needs_answer"

    # The owner sees its task's question.
    key = Keys.issue("owner", owner)
    assert [_] = p("attention_list", %{}, access: :scoped, context_key: key)["items"]

    assert %{"item" => %{"state" => "answered", "answer" => "blue"}} =
             p("attention_answer", %{"id" => item["id"], "answer" => "blue"})

    %{"task" => resumed} = p("tasks_get", %{"task_id" => task["task_id"]})
    refute resumed["state"] == "needs_input"
    assert task_items(task) == []
    refute signal(owner) == "needs_answer"
  end

  test "a stale answer is refused and the item stays open with the error" do
    task = start!(owner!())
    ask!(task, "First question?")
    [item] = task_items(task)

    # The item still shows an older question than the task now asks.
    Repo.update_all(Item, set: [expected: "An older question?"])

    assert code("attention_answer", %{"id" => item["id"], "answer" => "x"}) == "conflict"
    assert [%{"state" => "open", "error" => error}] = task_items(task)
    assert error =~ "no longer waits on that question"
  end

  test "a new question supersedes the open one; the item closes when the task stops" do
    task = start!(owner!())
    ask!(task, "One?")
    ask!(task, "Two?")
    assert [%{"question" => "Two?"}] = task_items(task)

    p("tasks_stop", %{"task_id" => task["task_id"]})
    assert task_items(task) == []
    assert Enum.all?(task_items(task, "settled"), &(&1["state"] == "resolved"))
  end

  test "an answer by tasks_message closes the item as answered" do
    task = start!(owner!())
    ask!(task, "Free text?")

    p("tasks_message", %{"task_id" => task["task_id"], "text" => "my answer"})

    assert [%{"state" => "answered", "answer" => "my answer"}] = task_items(task, "settled")
  end

  test "tasks_message: admin and the task's own owner, never another owner" do
    owner = owner!()
    task = start!(owner)
    other = Keys.issue("owner", owner!())
    own = Keys.issue("owner", owner)
    args = %{"task_id" => task["task_id"], "text" => "hi"}

    assert code("tasks_message", args, access: :scoped) == "forbidden"
    assert code("tasks_message", args, access: :scoped, context_key: other) == "forbidden"
    assert %{"route" => _} = p("tasks_message", args, access: :scoped, context_key: own)
  end

  test "expected_question makes tasks_message conditional" do
    task = start!(owner!())
    ask!(task, "Now?")
    args = %{"task_id" => task["task_id"], "text" => "yes"}

    assert code("tasks_message", Map.put(args, "expected_question", "Then?")) == "conflict"
    assert %{"route" => _} = p("tasks_message", Map.put(args, "expected_question", "Now?"))
  end

  test "automatic failure items are deduplicated and resolve when the condition clears" do
    Feeds.mirror_failed("repo-x", "fetch failed: https://u:pw@example.com/x.git")
    Feeds.mirror_failed("repo-x", "fetch failed again")

    assert [%{"kind" => "alert", "message" => message}] =
             Enum.filter(p("attention_list")["items"], &(&1["source"] == "mirror_sync"))

    refute message =~ "pw@"

    Feeds.mirror_conflict("ctx_1", "decisions/x.md")
    assert Enum.any?(p("attention_list")["items"], &(&1["source"] == "mirror_conflict"))

    Feeds.mirror_ok("repo-x")
    Feeds.mirror_cleared(["ctx_1"])
    assert p("attention_list")["items"] == []

    # Alerts come after questions and approvals.
    Feeds.mirror_failed("repo-y", "down")
    p("attention_ask", %{"kind" => "gate", "action" => "merge", "risk" => "low"})
    p("attention_ask", %{"question" => "q?"})
    assert Enum.map(p("attention_list")["items"], & &1["kind"]) == ["ask", "gate", "alert"]
  end

  test "an owner's failing alert sets its signal" do
    owner = owner!()
    task = start!(owner)
    # As gen_agent_server gives a task: its short id.
    task = Map.put(task, "id", task["task_id"])
    Feeds.commit_failed(task, "nothing to commit")
    assert signal(owner) == "failing"
    Feeds.task(task, "task_committed")
    assert signal(owner) == "quiet"
  end

  test "the mirror alert's subject and every stored field carry no credentials" do
    Feeds.mirror_failed(
      "https://u:secret@example.com/ctx.git",
      "push failed: https://u:secret@example.com"
    )

    [item] = Enum.filter(p("attention_list")["items"], &(&1["source"] == "mirror_sync"))
    refute inspect(item) =~ "secret"
    refute inspect(Repo.all(Item)) =~ "secret"
    Feeds.mirror_ok("https://u:secret@example.com/ctx.git")
    assert p("attention_list")["items"] == []
  end

  test "a failed commit raises one item; a worker-reported stop clears its alert" do
    owner = owner!()
    task = start!(owner)
    task = Map.put(task, "id", task["task_id"])

    # Back to needs_input: the task's question is the one item.
    Feeds.commit_failed(Map.put(task, "state", "needs_input"), "boom")
    assert Enum.filter(p("attention_list")["items"], &(&1["source"] == "task_commit")) == []

    Feeds.commit_failed(Map.put(task, "state", "working"), "boom https://u:pw@x.example")
    assert [alert] = Enum.filter(p("attention_list")["items"], &(&1["source"] == "task_commit"))
    refute alert["message"] =~ "pw@"

    p(
      "tasks_update",
      %{"task_id" => task["task_id"], "report_key" => report_key(task), "state" => "stopped"},
      access: :runner
    )

    assert Enum.filter(p("attention_list")["items"], &(&1["source"] == "task_commit")) == []
  end

  test "an answered question is not raised again while the task still shows it" do
    task = start!(owner!())
    ask!(task, "Once?")
    [item] = task_items(task)
    p("attention_answer", %{"id" => item["id"], "answer" => "yes"})

    # The task, as a live delivery may leave it, still shows the question.
    Feeds.task(%{"id" => task["task_id"], "state" => "needs_input", "question" => "Once?"}, "x")
    assert task_items(task) == []
  end

  test "a failed send keeps the item open, returns the error and records an event" do
    task = start!(owner!())
    ask!(task, "Send?")
    [item] = task_items(task)
    GenAgentServer.task_stop(task["task_id"], server: Runtime.server())

    assert %{"error" => %{"code" => code}} =
             p("attention_answer", %{"id" => item["id"], "answer" => "x"})

    assert code in ~w(conflict unavailable not_found closed)

    assert [%{"error" => error}] =
             Enum.filter(
               p("attention_list", %{"state" => "all"})["items"],
               &(&1["id"] == item["id"])
             )

    assert is_binary(error)

    assert Repo.exists?(from(e in Event, where: e.kind == "attention_delivery_failed"))
  end

  test "reconcile brings in questions and stops that fio did not see" do
    task = start!(owner!())
    ask!(task, "Seen?")
    # As if the item were never raised (a task waiting before this feed).
    Repo.delete_all(Item)
    :ok = Reconciler.run()
    assert [%{"question" => "Seen?"}] = task_items(task)

    # gen_agent_server stops it without fio.
    {:ok, _} = GenAgentServer.task_stop(task["task_id"], server: Runtime.server())
    :ok = Reconciler.run()
    assert task_items(task) == []
  end

  test "a message settles only the item for the question the task waited on" do
    task = start!(owner!())
    ask!(task, "Current?")
    # The open item is for another question than the task waits on.
    Repo.update_all(Item, set: [expected: "Older?"])

    p("tasks_message", %{"task_id" => task["task_id"], "text" => "an answer"})
    assert [%{"state" => "open"}] = task_items(task)
  end
end
