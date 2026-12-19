defmodule Fio.AgentsFeedTest do
  use Fio.MCPCase

  import Ecto.Query

  alias Fio.Activity.Event
  alias Fio.Agents.{Feed, Runtime}

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp start!(name) do
    assert %{"ok" => true} =
             payload!(
               call_tool("agents_agent_start", %{"agent" => name, "persona" => "claude-builder"})
             )

    on_exit(fn -> GenAgentServer.stop_agent(name, server: Runtime.server()) end)
    name
  end

  defp events(ref) do
    Feed.sync()

    from(e in Event, where: e.ref == ^ref, order_by: e.seq)
    |> Fio.Repo.all()
    |> Enum.map(&Event.to_data/1)
  end

  # Without Feed.sync/0: only the subscription can deliver (the test
  # interval is an hour).
  defp live_events(ref) do
    from(e in Event, where: e.ref == ^ref, order_by: e.seq)
    |> Fio.Repo.all()
    |> Enum.map(&Event.to_data/1)
  end

  defp lost_events(ref), do: ref |> events() |> Enum.filter(&(&1["kind"] == "job_lost"))

  defp restart_feed! do
    old = Process.whereis(Feed)
    ref = Process.monitor(old)
    Process.exit(old, :kill)
    assert_receive {:DOWN, ^ref, _, _, _}
    wait_until(fn -> Process.whereis(Feed) not in [nil, old] end)
  end

  defp wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries == 0 -> flunk("condition never held")
      true -> Process.sleep(50) && wait_until(fun, tries - 1)
    end
  end

  test "a job's changes show in Activity as they happen" do
    name = start!(uniq("feed"))

    %{"job" => %{"id" => id}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "hi", "wait_seconds" => 5})
      )

    kinds = id |> events() |> Enum.map(& &1["kind"])
    assert "job_completed" in kinds
    assert "job_queued" in kinds or "job_running" in kinds

    assert [%{"subject" => ^name, "summary" => summary} | _] =
             id |> events() |> Enum.filter(&(&1["kind"] == "job_completed"))

    assert summary =~ id
  end

  test "a restart mid-job: the named agent resumes, the job is lost and reported, never replayed" do
    name = start!(uniq("restart"))

    # A first turn, so the agent has a conversation to resume.
    %{"job" => %{"status" => "completed"}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "remember", "wait_seconds" => 5})
      )

    %{"agent" => %{"session_id" => session}} =
      payload!(call_tool("agents_agent_get", %{"agent" => name}))

    assert is_binary(session)

    %{"job" => %{"id" => cut}} =
      payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "slow:5000"}))

    wait_until(fn ->
      match?(
        %{"job" => %{"status" => "running"}},
        payload!(call_tool("agents_job_get", %{"job_id" => cut}))
      )
    end)

    # The node going down: the agent server stops with the job running,
    # then starts again from its files.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    # Agents stop with the server (gen_agent_server 200).
    assert GenAgent.whereis(name) == nil
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)

    wait_until(fn ->
      try do
        match?({:ok, _}, GenAgentServer.get_agent(name, server: Runtime.server()))
      catch
        :exit, _ -> false
      end
    end)

    # The cut-off job is lost.
    assert %{"job" => %{"status" => "lost"}, "done" => true} =
             payload!(call_tool("agents_job_get", %{"job_id" => cut}))

    # Activity reports it once, saying it was not replayed, and again only
    # once after the feed itself restarts.
    assert [%{"summary" => summary}] = lost_events(cut)
    assert summary =~ "not replayed"
    restart_feed!()
    assert [_] = lost_events(cut)

    # The named agent is back with its conversation.
    assert %{"agent" => %{"session_id" => ^session}} =
             payload!(call_tool("agents_agent_get", %{"agent" => name}))

    # Nothing re-ran the cut-off prompt: no job after it started on this agent.
    %{"jobs" => jobs} = payload!(call_tool("agents_job_list", %{"agent" => name, "limit" => 50}))
    assert Enum.all?(jobs, &(&1["status"] in ["completed", "lost"]))
    assert length(jobs) == 2

    # The agent takes new work in the same conversation.
    assert %{"job" => %{"status" => "completed"}} =
             payload!(
               call_tool("agents_submit", %{
                 "agent" => name,
                 "prompt" => "again",
                 "wait_seconds" => 5
               })
             )
  end

  test "a feed restart does not report a run again" do
    name = start!(uniq("again"))

    %{"job" => %{"id" => id}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "x", "wait_seconds" => 5})
      )

    before = events(id)
    assert Enum.any?(before, &(&1["kind"] == "job_completed"))
    restart_feed!()
    assert events(id) == before
  end

  test "changes arrive live, also after the agent server restarts" do
    name = start!(uniq("live"))

    %{"job" => %{"id" => first}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "x", "wait_seconds" => 5})
      )

    wait_until(fn -> Enum.any?(live_events(first), &(&1["kind"] == "job_completed")) end)

    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)

    wait_until(fn ->
      try do
        match?({:ok, _}, GenAgentServer.get_agent(name, server: Runtime.server()))
      catch
        :exit, _ -> false
      end
    end)

    # Subscribed again, so the next change comes by message.
    wait_until(fn -> :sys.get_state(Feed).sub != nil end)

    %{"job" => %{"id" => second}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "y", "wait_seconds" => 5})
      )

    wait_until(fn -> Enum.any?(live_events(second), &(&1["kind"] == "job_completed")) end)
  end

  test "a busy feed reports every change from its subscription, none skipped" do
    name = start!(uniq("busy"))
    Feed.sync()
    :sys.suspend(Feed)

    ids =
      for i <- 1..100 do
        %{"job" => %{"id" => id}} =
          payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "b#{i}"}))

        id
      end

    last = List.last(ids)

    wait_until(
      fn ->
        match?(%{"done" => true}, payload!(call_tool("agents_job_get", %{"job_id" => last})))
      end,
      400
    )

    skipped_before = from(e in Event, where: e.kind == "job_changes_skipped") |> Fio.Repo.all()
    :sys.resume(Feed)
    Feed.sync()

    assert from(e in Event, where: e.kind == "job_changes_skipped") |> Fio.Repo.all() ==
             skipped_before

    assert Enum.all?(ids, fn id -> Enum.any?(events(id), &(&1["kind"] == "job_completed")) end)
  end

  test "a feed that fell behind the server's window says so once and carries on" do
    name = start!(uniq("behind"))
    Feed.sync()

    # More changes than the server keeps (256), while the feed is stopped:
    # no subscription holds them.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Feed)

    ids =
      for i <- 1..150 do
        %{"job" => %{"id" => id}} =
          payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "n#{i}"}))

        id
      end

    last = List.last(ids)

    wait_until(
      fn ->
        match?(%{"done" => true}, payload!(call_tool("agents_job_get", %{"job_id" => last})))
      end,
      400
    )

    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Feed)
    Feed.sync()

    skipped =
      from(e in Event, where: e.kind == "job_changes_skipped") |> Fio.Repo.all()

    assert [_ | _] = skipped
    count = length(skipped)

    # It carries on: new work shows up.
    %{"job" => %{"id" => next}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "after", "wait_seconds" => 5})
      )

    assert Enum.any?(events(next), &(&1["kind"] == "job_completed"))

    assert length(
             from(e in Event, where: e.kind == "job_changes_skipped")
             |> Fio.Repo.all()
           ) == count
  end

  test "a refused cursor: the feed settles the jobs it tracked and carries on" do
    name = start!(uniq("refused"))

    %{"job" => %{"id" => id}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "x", "wait_seconds" => 5})
      )

    Feed.sync()
    before = id |> events() |> Enum.count(&(&1["kind"] == "job_completed"))

    # As if the feed had last seen the job running, with a cursor the server
    # cannot read.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Feed)
    :persistent_term.put({Feed, :state}, {"not-a-cursor", %{id => "running"}})
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Feed)
    Feed.sync()

    assert id |> events() |> Enum.count(&(&1["kind"] == "job_completed")) == before + 1
    refute Map.has_key?(:sys.get_state(Feed).tracked, id)

    %{"job" => %{"id" => next}} =
      payload!(
        call_tool("agents_submit", %{"agent" => name, "prompt" => "y", "wait_seconds" => 5})
      )

    assert Enum.any?(events(next), &(&1["kind"] == "job_completed"))
  end

  test "a job lost in a restart the feed never saw running is still reported once" do
    name = start!(uniq("unseen"))
    Feed.sync()

    # The feed is down while the job starts, so it never tracks it.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Feed)

    %{"job" => %{"id" => cut}} =
      payload!(call_tool("agents_submit", %{"agent" => name, "prompt" => "slow:5000"}))

    wait_until(fn ->
      match?(
        %{"job" => %{"status" => "running"}},
        payload!(call_tool("agents_job_get", %{"job_id" => cut}))
      )
    end)

    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)

    wait_until(fn ->
      try do
        match?({:ok, _}, GenAgentServer.get_agent(name, server: Runtime.server()))
      catch
        :exit, _ -> false
      end
    end)

    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Feed)

    assert [%{"summary" => summary}] = lost_events(cut)
    assert summary =~ "not replayed"
    restart_feed!()
    assert [_] = lost_events(cut)
  end
end
