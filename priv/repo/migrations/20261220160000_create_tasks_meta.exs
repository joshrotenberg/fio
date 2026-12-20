defmodule Fio.Repo.Migrations.CreateTasksMeta do
  use Ecto.Migration

  def change do
    # What fio adds to a gen_agent_server task: who started it, and the hash
    # of the key its worker reports with.
    create table(:tasks_meta, primary_key: false) do
      add :task_id, :string, primary_key: true
      add :started_by, :string, null: false
      add :report_key_hash, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
    end
  end
end
