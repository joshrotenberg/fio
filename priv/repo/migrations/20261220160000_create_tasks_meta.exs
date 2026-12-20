defmodule Fio.Repo.Migrations.CreateTasksMeta do
  use Ecto.Migration

  def change do
    # What fio adds to a gen_agent_server task: who started it, and the hash
    # of the key its worker reports with.
    # Written before the task starts, keyed by the report key, so a worker
    # that reports at once finds it; the task id is filled in after the start.
    create table(:tasks_meta, primary_key: false) do
      add :report_key_hash, :string, primary_key: true
      add :task_id, :string
      add :started_by, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
    end

    create unique_index(:tasks_meta, [:task_id])
  end
end
