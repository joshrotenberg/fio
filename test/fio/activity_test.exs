defmodule Fio.ActivityTest do
  use Fio.MCPCase

  alias Fio.Activity
  alias Fio.Activity.Event
  alias Fio.Context.{Keys, Mirror}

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

    call_tool("system_doctor", %{}, access: :runner)
    assert_receive {:activity, %{"summary" => "system_doctor by runner: forbidden"}}

    call_tool("tasks_list", %{"limit" => 0})
    assert_receive {:activity, %{"summary" => "tasks_list by admin: invalid_input"}}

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

  describe "activity_changes" do
    test "a snapshot, then every later event once and in order, without events of its own" do
      Activity.append(%{facility: "chg", kind: "note", summary: "before"})
      %{"cursor" => c0, "snapshot" => snap} = payload!(call_tool("activity_changes", %{}))
      assert List.last(snap)["summary"] == "before"

      for n <- 1..3, do: Activity.append(%{facility: "chg", kind: "note", summary: "after #{n}"})

      %{"cursor" => c1, "events" => events} =
        payload!(call_tool("activity_changes", %{"cursor" => c0}))

      assert Enum.map(events, & &1["summary"]) == ["after 1", "after 2", "after 3"]
      # Reading wrote nothing, so the reader is at the end.
      assert %{"events" => [], "cursor" => ^c1} =
               payload!(call_tool("activity_changes", %{"cursor" => c1}))
    end

    test "pages with limit" do
      %{"cursor" => c0} = payload!(call_tool("activity_changes", %{"limit" => 1}))
      for n <- 1..3, do: Activity.append(%{facility: "chg", kind: "note", summary: "p#{n}"})

      %{"cursor" => c1, "events" => [%{"summary" => "p1"}]} =
        payload!(call_tool("activity_changes", %{"cursor" => c0, "limit" => 1}))

      %{"events" => [%{"summary" => "p2"}, %{"summary" => "p3"}]} =
        payload!(call_tool("activity_changes", %{"cursor" => c1}))
    end

    test "a cursor older than retention gets resync_required, also after the events are gone" do
      {:ok, %{"seq" => old}} = Activity.append(%{facility: "chg", kind: "note", summary: "old"})
      Activity.append(%{facility: "chg", kind: "note", summary: "newest"})

      import Ecto.Query
      past = DateTime.add(DateTime.utc_now(), -40, :day)

      Fio.Repo.update_all(from(e in Event, where: e.seq <= ^old),
        set: [at: past]
      )

      Activity.prune()

      assert %{"error" => %{"code" => "resync_required"}} =
               payload!(call_tool("activity_changes", %{"cursor" => Integer.to_string(old - 1)}))

      assert %{"events" => [%{"summary" => "newest"}]} =
               payload!(call_tool("activity_changes", %{"cursor" => Integer.to_string(old)}))
    end

    test "a cursor past the newest event is invalid_input" do
      %{"cursor" => c} = payload!(call_tool("activity_changes", %{}))
      ahead = Integer.to_string(String.to_integer(c) + 1000)

      assert %{"error" => %{"code" => "invalid_input"}} =
               payload!(call_tool("activity_changes", %{"cursor" => ahead}))
    end

    test "is admin only" do
      assert %{"error" => %{"code" => "forbidden"}} =
               payload!(call_tool("activity_changes", %{}, access: :scoped))
    end
  end

  test "activity_now reports live state" do
    assert %{"jobs" => jobs, "tasks" => tasks, "owners" => owners, "mirror" => mirror} =
             payload!(call_tool("activity_now"))

    assert is_list(jobs) and is_list(tasks) and is_list(owners)
    assert %{"configured" => false, "syncing" => false} = mirror
  end

  describe "redaction" do
    test "a key inside other text, and a secret near the clip point, are redacted" do
      key = "fck_" <> String.duplicate("B", 32)
      {:ok, e} = Activity.append(%{facility: "redact", kind: "note", summary: "x#{key} _#{key}"})
      refute e["summary"] =~ key

      long = String.duplicate("a", 480) <> " https://josh:s3cret@example.com/repo.git"
      {:ok, e} = Activity.append(%{facility: "redact", kind: "note", summary: long})
      refute e["summary"] =~ "s3cret"
      assert String.length(e["summary"]) <= 500
    end

    test "rows stored before redaction are redacted on read" do
      raw =
        Fio.Repo.insert!(%Event{
          at: DateTime.utc_now(),
          node: "test-node",
          facility: "old",
          kind: "note",
          summary: "fetch https://josh:s3cret@example.com/x.git failed"
        })

      %{"events" => events} = payload!(call_tool("activity_tail", %{"facility" => "old"}))
      assert [%{"summary" => summary}] = events
      refute summary =~ "s3cret"

      %{"snapshot" => snap} = payload!(call_tool("activity_changes", %{}))
      refute Enum.find(snap, &(&1["seq"] == raw.seq))["summary"] =~ "s3cret"
    end

    test "credentials in URLs and key-like tokens never reach the log" do
      key = "fck_" <> String.duplicate("A", 32)

      {:ok, e} =
        Activity.append(%{
          facility: "redact",
          kind: "note",
          summary: "push to https://josh:ghp_secret@github.com/x.git failed; key #{key}",
          subject: "Authorization: Bearer abc.def-123",
          ref: "ssh://git:pw@host/repo"
        })

      for text <- [e["summary"], e["subject"], e["ref"]] do
        refute text =~ "ghp_secret"
        refute text =~ key
        refute text =~ "abc.def-123"
        refute text =~ ":pw@"
      end

      assert e["summary"] =~ "https://[redacted]@github.com/x.git"
      refute Fio.Repo.get(Event, e["seq"]).summary =~ "ghp_secret"
    end
  end

  test "a run across the facilities leaves no key or credentialed URL in any event" do
    root = Path.join(System.tmp_dir!(), "fio-act-#{System.unique_integer([:positive])}")
    clone = Path.join(root, "clone")
    File.mkdir_p!(clone)
    {_, 0} = System.cmd("git", ["init", "--quiet", "-b", "main", clone])

    Application.put_env(:fio, Mirror,
      path: clone,
      url: "https://josh:s3cret@127.0.0.1:9/x.git"
    )

    on_exit(fn ->
      Application.delete_env(:fio, Mirror)
      File.rm_rf!(root)
    end)

    name = "act-#{System.unique_integer([:positive])}"

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => name,
          "kind" => "topic",
          "subject" => "a topic",
          "persona" => "claude-builder"
        })
      )

    # Keys exist for the owner (issued on create) and for a task.
    task_key = Keys.issue("task", "task_scan")

    payload!(
      call_tool("context_put", %{"scope" => "node", "kind" => "decision", "text" => "Scan me"})
    )

    payload!(
      call_tool("context_put", %{"scope" => "node", "kind" => "fact", "text" => "key #{task_key}"})
    )

    payload!(call_tool("owners_rotate", %{"name" => name, "note" => "Handover for the scan"}))
    payload!(call_tool("policy_list", %{}))
    Mirror.sync()

    events = Fio.Repo.all(Event)
    assert Enum.any?(events, &(&1.kind == "mirror_sync_failed"))

    for e <- events, text <- [e.summary, e.subject, e.ref], is_binary(text) do
      refute text =~ ~r/fck_[A-Za-z0-9_-]{8,}/, "a key in #{e.kind}: #{text}"
      refute text =~ ~r{://[^/\s@]+:[^/\s@\]]+@}, "a credentialed URL in #{e.kind}: #{text}"
      refute text =~ "s3cret"
    end
  end
end
