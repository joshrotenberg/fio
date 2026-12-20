defmodule Fio.Repo.Migrations.CreateContextTables do
  use Ecto.Migration

  def change do
    create table(:context_entries, primary_key: false) do
      add :id, :string, primary_key: true
      add :scope, :string, null: false
      add :scope_id, :string
      # For task scope, the task's owner (or "leader"): the owner reads them.
      add :parent, :string
      add :kind, :string, null: false
      add :text, :text, null: false
      add :author, :string, null: false
      add :revision, :integer, null: false, default: 1
      add :inserted_at, :utc_datetime_usec, null: false
      add :updated_at, :utc_datetime_usec, null: false
    end

    create index(:context_entries, [:scope, :scope_id, :updated_at])

    # One row per write, in order: the change feed. Each row keeps the
    # revision as written, so a reader gets every revision, not the latest.
    create table(:context_changes, primary_key: false) do
      add :seq, :integer, primary_key: true
      add :entry_id, :string, null: false
      add :revision, :integer, null: false
      add :scope, :string, null: false
      add :scope_id, :string
      add :parent, :string
      add :kind, :string, null: false
      add :text, :text, null: false
      add :author, :string, null: false
      add :at, :utc_datetime_usec, null: false
    end

    # The highest seq pruned, so a cursor older than retention is refused
    # also after a restart.
    create table(:context_feed, primary_key: false) do
      add :id, :integer, primary_key: true
      add :pruned_through, :integer, null: false, default: 0
    end

    create table(:context_keys, primary_key: false) do
      add :key_hash, :string, primary_key: true
      add :scope, :string, null: false
      add :scope_id, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
      add :revoked_at, :utc_datetime_usec
    end

    create index(:context_keys, [:scope, :scope_id])
  end
end
