defmodule Fio.Repo.Migrations.CreatePolicyTables do
  use Ecto.Migration

  def change do
    create table(:policy_rules, primary_key: false) do
      add :id, :string, primary_key: true
      add :scope, :string, null: false
      add :scope_id, :string
      add :kind, :string, null: false
      add :hook, :string, null: false
      add :text, :text
      add :effect, :map
      add :enabled, :boolean, null: false, default: true
      add :source, :string, null: false
      add :revision, :integer, null: false, default: 1
      add :updated_at, :utc_datetime_usec, null: false
    end

    # What a mechanical rule decided, for policy_check to explain. Recorded
    # before the task starts (subject: the start's report-key hash), then
    # bound to the task.
    create table(:policy_decisions, primary_key: false) do
      add :subject, :string, primary_key: true
      add :task_id, :string
      add :hook, :string, null: false
      add :role, :string, null: false
      add :rule, :string
      add :persona, :string, null: false
      add :provider, :string
      add :reason, :text, null: false
      add :inserted_at, :utc_datetime_usec, null: false
    end

    create index(:policy_decisions, [:hook, :role, :inserted_at])
    create unique_index(:policy_decisions, [:task_id])
  end
end
