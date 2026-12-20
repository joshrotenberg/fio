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

  defp wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries == 0 -> flunk("condition never held")
      true -> Process.sleep(50) && wait_until(fun, tries - 1)
    end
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

    assert %{"owner" => ^owner, "asks" => []} =
             payload!(call_tool("owners_get", %{"name" => name}, access: :scoped))

    %{"owners" => owners} = payload!(call_tool("owners_list", %{"kind" => "repo"}))
    assert owner in owners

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

  test "a repeat with the same idempotency key returns the first job" do
    %{"name" => name} = create!()
    key = uniq("key")

    %{"job" => %{"id" => id}} = ask!(name, %{"idempotency_key" => key})
    %{"job" => %{"id" => ^id}} = ask!(name, %{"idempotency_key" => key})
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
    %{"ok" => true} = ask!(name)

    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)
    wait_until(fn -> agent_running?(agent) end)

    %{"ok" => true, "job" => %{"id" => id}} = ask!(name)
    {:ok, job} = GenAgentServer.get_job(id, server: Runtime.server())
    assert job["agent"] == agent
  end

  test "unknown owners are not_found" do
    assert %{"error" => %{"code" => "not_found"}} = ask!("nobody-here")

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("owners_get", %{"name" => "nobody-here"}))
  end
end
