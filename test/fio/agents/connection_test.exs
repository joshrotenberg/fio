defmodule Fio.Agents.ConnectionTest do
  use ExUnit.Case, async: true

  alias Fio.Agents.Connection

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

  test "a context key goes in a secret env var and a header, only when given" do
    {:ok, without} = Connection.options("codex", %{}, :runner)
    refute Map.has_key?(without["env"], "FIO_CONTEXT_KEY")
    refute Enum.any?(without["config_overrides"], &(&1 =~ "env_http_headers"))

    {:ok, with} = Connection.options("codex", %{}, :runner, "fck_test_key_0123456789")
    assert with["env"]["FIO_CONTEXT_KEY"] == "fck_test_key_0123456789"
    assert with["env"]["FIO_MCP_TOKEN"]

    assert ~s(mcp_servers.fio.env_http_headers={"x-fio-context-key"="FIO_CONTEXT_KEY"}) in with[
             "config_overrides"
           ]

    refute Enum.any?(with["config_overrides"], &(&1 =~ "fck_test_key"))
  end
end
