defmodule Fio.Repo.Migrations.RenameTasksMetaReportKeyHash do
  use Ecto.Migration

  # gen_agent_server gives the worker its report key now; fio's own key only
  # names a start.
  def change do
    rename table(:tasks_meta), :report_key_hash, to: :start_key_hash
  end
end
