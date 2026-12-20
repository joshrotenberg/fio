defmodule Fio.Agents.ConnectionTest do
  use ExUnit.Case, async: true

  alias Fio.Agents.Connection

  defp tool_overrides(level) do
    {:ok, options} = Connection.options("codex", %{}, level)
    Enum.filter(options["config_overrides"], &(&1 =~ ~r/tools|approval/))
  end

  test "a Codex worker sees only the report tool and its alias, pre-approved" do
    assert Enum.sort(tool_overrides(:runner)) == [
             ~s(mcp_servers.fio.enabled_tools=["tasks_update","task_update"]),
             ~s(mcp_servers.fio.tools.task_update.approval_mode="approve"),
             ~s(mcp_servers.fio.tools.tasks_update.approval_mode="approve")
           ]
  end

  test "a Codex owner gets no tool limits or approvals from the runner entry" do
    assert tool_overrides(:scoped) == []
  end
end
