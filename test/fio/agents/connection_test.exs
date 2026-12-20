defmodule Fio.Agents.ConnectionTest do
  use Fio.DataCase

  alias Fio.Agents.Connection
  alias Fio.Context.Keys

  defp overrides(level, key \\ nil) do
    {:ok, options} = Connection.options("codex", %{}, level, key)
    options["config_overrides"]
  end

  defp tool_overrides(level), do: Enum.filter(overrides(level), &(&1 =~ ~r/tools|approval/))

  defp enabled(level) do
    [line] =
      Enum.filter(overrides(level), &String.starts_with?(&1, "mcp_servers.fio.enabled_tools="))

    line |> String.replace_prefix("mcp_servers.fio.enabled_tools=", "") |> JSON.decode!()
  end

  test "a Codex worker sees only its report and context tools, pre-approved" do
    tools = ~w(tasks_update task_update context_put context_get context_brief)
    assert enabled(:runner) == tools

    for t <- tools,
        do:
          assert(
            ~s(mcp_servers.fio.tools.#{t}.approval_mode="approve") in tool_overrides(:runner)
          )

    assert length(tool_overrides(:runner)) == length(tools) + 1
  end

  test "a Codex owner sees only its own list, pre-approved, and no admin tools" do
    tools = enabled(:scoped)
    assert "tasks_start" in tools and "context_put" in tools and "owners_rotate" in tools

    refute Enum.any?(
             tools,
             &(&1 in ~w(owners_create owners_retire agents_persona_put context_changes))
           )

    assert length(tool_overrides(:scoped)) == length(tools) + 1
  end

  test "a context key goes to Codex through a launcher and a 0600 file, never into an option" do
    {:ok, without} = Connection.options("codex", %{}, :runner)
    refute Map.has_key?(without, "binary")
    refute Map.has_key?(without["env"], "FIO_CONTEXT_KEY_FILE")
    refute Enum.any?(without["config_overrides"], &(&1 =~ "env_http_headers"))

    key = Keys.issue("task", "conn-test")
    {:ok, with} = Connection.options("codex", %{}, :runner, key)
    refute inspect(with) =~ key

    assert File.read!(with["env"]["FIO_CONTEXT_KEY_FILE"]) == key
    assert Bitwise.band(File.stat!(with["env"]["FIO_CONTEXT_KEY_FILE"]).mode, 0o777) == 0o600
    assert with["env"]["FIO_CONTEXT_EXEC"] == "codex"
    assert File.read!(with["binary"]) =~ "FIO_CONTEXT_KEY="

    assert ~s(mcp_servers.fio.env_http_headers={"x-fio-context-key"="FIO_CONTEXT_KEY"}) in with[
             "config_overrides"
           ]

    # Revoking the key deletes its files.
    Keys.revoke("task", "conn-test")
    refute File.exists?(with["env"]["FIO_CONTEXT_KEY_FILE"])
  end

  test "Claude sessions are denied reads of the node's secrets" do
    {:ok, options} = Connection.options("claude", %{}, :runner)
    dir = Fio.Node.data_dir()
    assert "Read(/#{dir}/mcp/**)" in options["disallowed_tools"]
    assert "Read(/#{dir}/tokens.json)" in options["disallowed_tools"]
    assert "Read(/#{dir}/agents/**)" in options["disallowed_tools"]
  end
end
