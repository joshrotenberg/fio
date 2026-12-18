defmodule Fio.Plugin.CheckTest do
  # Calls the node over real HTTP, as the plugin does: the endpoint is served
  # on the test port for the duration of each test.
  use Fio.MCPCase

  alias Fio.Plugin.Check

  @url "http://127.0.0.1:4002/mcp"

  setup do
    start_supervised!({Bandit, plug: FioWeb.Endpoint, ip: {127, 0, 0, 1}, port: 4002})
    :ok
  end

  test "the admin token reaches the node and sees every tool" do
    assert {:ok, %{"node" => node, "tools" => tools}} = Check.run(@url, token(:admin))
    assert %{"name" => "test-node", "access" => "admin"} = node
    refute Map.has_key?(node, "ok")
    assert "nodes_self" in tools
    assert "activity_tail" in tools
    assert tools == Enum.sort(tools)
  end

  test "a lower token sees only what it may call" do
    assert {:ok, %{"node" => %{"access" => "runner"}, "tools" => tools}} =
             Check.run(@url, token(:runner))

    refute "activity_tail" in tools
  end

  test "failures say what to fix" do
    assert {:error, msg} = Check.run(@url, "wrong")
    assert msg =~ "401"
    assert {:error, msg} = Check.run("http://127.0.0.1:4002/nothing", token(:admin))
    assert msg =~ "404"
    assert {:error, msg} = Check.run("http://127.0.0.1:1/mcp", token(:admin))
    assert msg =~ "Is the node running"
  end

  test "tools group by facility" do
    assert Check.by_facility(~w(nodes_self activity_tail agents_job_wait agents_run)) == [
             {"activity", ["activity_tail"]},
             {"agents", ["agents_job_wait", "agents_run"]},
             {"nodes", ["nodes_self"]}
           ]
  end

  test "mix fio.check says when the token cannot start agents" do
    report = fn tools, access ->
      ExUnit.CaptureIO.capture_io(fn ->
        Mix.Tasks.Fio.Check.print(@url, %{
          "node" => %{"name" => "n", "version" => "0", "access" => access},
          "tools" => tools
        })
      end)
    end

    assert report.(~w(nodes_self agents_job_get), "admin") =~ "No agents_run"
    refute report.(~w(nodes_self agents_run), "admin") =~ "No agents_run"
    assert report.(~w(nodes_self), "runner") =~ "not the admin token"
  end
end
