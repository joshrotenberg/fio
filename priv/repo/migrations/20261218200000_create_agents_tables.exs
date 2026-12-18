defmodule Fio.Repo.Migrations.CreateAgentsTables do
  use Ecto.Migration

  def change do
    # Kind and parent per agent, until gen_agent_server has labels (package C).
    create table(:agents_meta, primary_key: false) do
      add :agent, :string, primary_key: true
      add :kind, :string, null: false
      add :parent, :string
      add :inserted_at, :utc_datetime_usec, null: false
    end

    # One row per idempotency key of a tool that starts something.
    create table(:agents_requests, primary_key: false) do
      add :key, :string, primary_key: true
      add :tool, :string, null: false
      add :fingerprint, :string, null: false
      # The first result as JSON; null while the first call is still running.
      add :result, :text
      add :inserted_at, :utc_datetime_usec, null: false
    end
  end
end
