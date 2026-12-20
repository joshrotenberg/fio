defmodule Fio.OwnersTest do
  use Fio.MCPCase

  import Ecto.Query

  alias Fio.Activity.Event
  alias Fio.Agents.Runtime

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp create!(args \\ %{}) do
    name = uniq("own")

    %{"ok" => true, "owner" => owner} =
      payload!(
        call_tool(
          "owners_create",
          Map.merge(
            %{
              "name" => name,
              "kind" => "repo",
              "subject" => "joshrotenberg/fio",
              "persona" => "claude-builder"
            },
            args
          )
        )
      )

    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> name, server: Runtime.server()) end)
    owner
  end

  defp ask!(name, args \\ %{}) do
    payload!(
      call_tool(
        "owners_ask",
        Map.merge(%{"name" => name, "prompt" => "x", "wait_seconds" => 5}, args)
      )
    )
  end

  defp agent_running?(agent) do
    match?({:ok, _}, GenAgentServer.get_agent(agent, server: Runtime.server()))
  catch
    :exit, _ -> false
  end

  test "create, get and list" do
    owner = create!(%{"checkouts" => ["/src/fio", "/src/fio-2"]})
    name = owner["name"]

    assert owner["id"] == Fio.Node.id("owner", name)
    assert owner["agent"] == "owner-" <> name
    assert owner["state"] == "active"
    assert owner["checkouts"] == ["/src/fio", "/src/fio-2"]

    # get and list add the derived signal.
    with_signal = Map.put(owner, "signal", "quiet")

    assert %{"owner" => ^with_signal, "asks" => []} =
             payload!(call_tool("owners_get", %{"name" => name}, access: :scoped))

    %{"owners" => owners} = payload!(call_tool("owners_list", %{"kind" => "repo"}))
    assert with_signal in owners

    assert %{"error" => %{"code" => "conflict"}} =
             payload!(
               call_tool("owners_create", %{
                 "name" => name,
                 "kind" => "repo",
                 "subject" => "x",
                 "persona" => "claude-builder"
               })
             )

    refute agent_running?(owner["agent"])
  end

  test "two owners may share a repository" do
    a = create!(%{"subject" => "genagent/shared"})
    b = create!(%{"subject" => "genagent/shared"})

    %{"owners" => owners} = payload!(call_tool("owners_list", %{"subject" => "genagent/shared"}))
    assert Enum.map(owners, & &1["name"]) |> Enum.sort() == Enum.sort([a["name"], b["name"]])
  end

  test "create refuses a bad kind, name or persona" do
    for args <- [
          %{"name" => "Bad Name"},
          %{"name" => String.duplicate("a", 43)},
          %{"kind" => "team"},
          %{"persona" => "no-such-persona"}
        ] do
      base = %{
        "name" => uniq("own"),
        "kind" => "topic",
        "subject" => "cars",
        "persona" => "claude-builder"
      }

      assert %{"ok" => false, "error" => %{"code" => code}} =
               payload!(call_tool("owners_create", Map.merge(base, args)))

      assert code == "invalid_input"
    end
  end

  test "the first ask starts the agent and later asks reuse it" do
    %{"name" => name, "agent" => agent} = create!()

    %{"ok" => true, "job" => %{"id" => first}} = ask!(name)
    assert agent_running?(agent)

    %{"agent" => %{"kind" => "owner"}} =
      payload!(call_tool("agents_agent_get", %{"agent" => agent}))

    %{"ok" => true, "job" => %{"id" => second}} = ask!(name)
    assert first != second
    {:ok, job} = GenAgentServer.get_job(second, server: Runtime.server())
    assert job["agent"] == agent

    %{"asks" => asks} = payload!(call_tool("owners_get", %{"name" => name}))
    assert Enum.map(asks, & &1["job_id"]) |> Enum.sort() == Enum.sort([first, second])
  end

  test "tags and the caller are recorded and shown in Activity" do
    %{"name" => name} = create!()
    tag = "asked_by:" <> Fio.Node.id("owner", "gas")

    %{"ok" => true, "ask" => ask, "job" => %{"id" => job}} = ask!(name, %{"tags" => [tag]})
    assert ask["tags"] == [tag]
    assert ask["started_by"] == "admin"

    event =
      Fio.Repo.one!(
        from(e in Event, where: e.kind == "owner_asked" and e.ref == ^job, select: e.summary)
      )

    assert event =~ tag
  end

  test "a repeat with the same idempotency key returns the first job, announced once" do
    %{"name" => name} = create!()
    key = uniq("key")

    %{"job" => %{"id" => id}} = ask!(name, %{"idempotency_key" => key})
    %{"job" => %{"id" => ^id}} = ask!(name, %{"idempotency_key" => key})

    assert 1 ==
             Fio.Repo.aggregate(
               from(e in Event, where: e.kind == "owner_asked" and e.ref == ^id),
               :count
             )

    %{"job" => %{"id" => other}} = ask!(name, %{"idempotency_key" => key, "tags" => ["t"]})
    assert other != id
  end

  test "a reused ask key with a different prompt is refused" do
    %{"name" => name} = create!()
    key = uniq("key")
    %{"job" => %{"id" => id}} = ask!(name, %{"idempotency_key" => key})

    assert %{"error" => %{"code" => "conflict", "message" => message}} =
             ask!(name, %{"idempotency_key" => key, "prompt" => "another"})

    assert message =~ id
  end

  test "an agent of the same name that the owner did not start is never adopted" do
    clash = uniq("clash")
    agent = "owner-" <> clash

    {:ok, _} =
      GenAgentServer.start_agent(agent, persona: "claude-builder", server: Runtime.server())

    on_exit(fn -> GenAgentServer.stop_agent(agent, server: Runtime.server()) end)

    assert %{"error" => %{"code" => "conflict"}} =
             payload!(
               call_tool("owners_create", %{
                 "name" => clash,
                 "kind" => "topic",
                 "subject" => "cars",
                 "persona" => "claude-builder"
               })
             )

    # One started after the owner was created is refused too, and retire
    # leaves it alone.
    %{"name" => name, "agent" => late} = create!()

    {:ok, _} =
      GenAgentServer.start_agent(late, persona: "claude-builder", server: Runtime.server())

    assert %{"error" => %{"code" => "conflict"}} = ask!(name)

    assert %{"error" => %{"code" => "conflict"}} =
             payload!(call_tool("owners_update", %{"name" => name, "persona" => "codex-builder"}))

    %{"owner" => %{"state" => "retired"}} =
      payload!(call_tool("owners_retire", %{"name" => name}))

    assert agent_running?(late)
    {:ok, info} = GenAgentServer.get_agent(late, server: Runtime.server())
    assert info["persona"] == "claude-builder"
  end

  test "tools accept the owner id as well as the name" do
    %{"id" => id, "name" => name} = create!()
    assert %{"ok" => true, "job" => %{"id" => job}} = ask!(id)

    assert %{"owner" => %{"name" => ^name}, "asks" => [%{"job_id" => ^job}]} =
             payload!(call_tool("owners_get", %{"name" => id}))
  end

  test "long tags still leave an Activity event" do
    %{"name" => name} = create!()
    tags = [String.duplicate("a", 256), String.duplicate("b", 256)]
    %{"ok" => true, "job" => %{"id" => job}} = ask!(name, %{"tags" => tags})

    summary =
      Fio.Repo.one!(
        from(e in Event, where: e.kind == "owner_asked" and e.ref == ^job, select: e.summary)
      )

    assert String.length(summary) <= 500

    asked_by = "asked_by:" <> Fio.Node.id("owner", "gas")
    %{"job" => %{"id" => job}} = ask!(name, %{"tags" => tags ++ [asked_by]})

    assert Fio.Repo.one!(
             from(e in Event, where: e.kind == "owner_asked" and e.ref == ^job, select: e.summary)
           ) =~ asked_by
  end

  test "a credentialed URL in a long tag is redacted before the tag is cut" do
    %{"name" => name} = create!()
    tag = String.duplicate("t", 60) <> "https://josh:s3cret-token@example.com/x"
    %{"job" => %{"id" => job}} = ask!(name, %{"tags" => [tag]})

    summary =
      Fio.Repo.one!(
        from(e in Event, where: e.kind == "owner_asked" and e.ref == ^job, select: e.summary)
      )

    refute summary =~ "s3cret"
  end

  test "update checks the persona even before the agent has started" do
    %{"name" => name} = create!()

    assert %{"error" => %{"code" => "invalid_input"}} =
             payload!(call_tool("owners_update", %{"name" => name, "persona" => "nope"}))
  end

  test "pause refuses asks; resume allows them again" do
    %{"name" => name} = create!()

    %{"owner" => %{"state" => "paused"}} = payload!(call_tool("owners_pause", %{"name" => name}))
    assert %{"error" => %{"code" => "conflict"}} = ask!(name)

    assert %{"error" => %{"code" => "conflict"}} =
             payload!(call_tool("owners_pause", %{"name" => name}))

    %{"owner" => %{"state" => "active"}} = payload!(call_tool("owners_resume", %{"name" => name}))
    assert %{"ok" => true} = ask!(name)
  end

  test "retire stops the agent and keeps the record" do
    %{"name" => name, "agent" => agent} = create!()
    %{"ok" => true} = ask!(name)
    assert agent_running?(agent)

    %{"owner" => %{"state" => "retired"}} =
      payload!(call_tool("owners_retire", %{"name" => name}))

    refute agent_running?(agent)
    assert %{"error" => %{"code" => "conflict"}} = ask!(name)

    %{"owners" => owners} = payload!(call_tool("owners_list", %{}))
    refute Enum.any?(owners, &(&1["name"] == name))
    %{"owners" => owners} = payload!(call_tool("owners_list", %{"include_retired" => true}))
    assert Enum.any?(owners, &(&1["name"] == name))
  end

  test "update changes the record and a running agent's persona" do
    %{"name" => name, "agent" => agent} = create!()
    %{"ok" => true} = ask!(name)

    %{"owner" => owner} =
      payload!(
        call_tool("owners_update", %{
          "name" => name,
          "persona" => "codex-builder",
          "checkouts" => ["/src/a"]
        })
      )

    assert owner["persona"] == "codex-builder"
    assert owner["checkouts"] == ["/src/a"]
    {:ok, info} = GenAgentServer.get_agent(agent, server: Runtime.server())
    assert info["persona"] == "codex-builder"
  end

  test "the owner resumes after the agent server restarts" do
    %{"name" => name, "agent" => agent} = create!()
    %{"ok" => true, "job" => %{"status" => "completed"}} = ask!(name)

    # The session id reaches the agent's definition after the job settles.
    wait_until(fn ->
      match?(
        %{"agent" => %{"session_id" => sid}} when is_binary(sid),
        payload!(call_tool("agents_agent_get", %{"agent" => agent}))
      )
    end)

    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)
    wait_until(fn -> agent_running?(agent) end)

    %{"ok" => true, "job" => %{"id" => id}} = ask!(name)
    {:ok, job} = GenAgentServer.get_job(id, server: Runtime.server())
    assert job["agent"] == agent
    # The fake backend counts the earlier turns of the conversation it resumed.
    assert job["result"]["text"] =~ "history=1"
  end

  test "unknown owners are not_found" do
    assert %{"error" => %{"code" => "not_found"}} = ask!("nobody-here")

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("owners_get", %{"name" => "nobody-here"}))
  end
end
