defmodule Fio.Agents.ConnectionTest do
  use ExUnit.Case, async: true

  alias Fio.Agents.Connection

  test "a Codex session pre-approves only the report tool and its alias" do
    {:ok, options} = Connection.options("codex", %{}, :runner)
    approvals = Enum.filter(options["config_overrides"], &(&1 =~ "approval"))

    assert Enum.sort(approvals) == [
             ~s(mcp_servers.fio.tools.task_update.approval_mode="approve"),
             ~s(mcp_servers.fio.tools.tasks_update.approval_mode="approve")
           ]
  end
end
