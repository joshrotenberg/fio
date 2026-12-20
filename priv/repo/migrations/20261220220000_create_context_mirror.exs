defmodule Fio.Repo.Migrations.CreateContextMirror do
  use Ecto.Migration

  def change do
    create table(:context_mirror, primary_key: false) do
      add :entry_id, :string, primary_key: true
      # The repository (its remote URL) the row's file is in.
      add :repo, :string
      add :path, :string
      add :state, :string, null: false
      add :revision, :integer, null: false, default: 0
      add :written_hash, :string
      add :file_status, :string
      add :error, :string
      add :updated_at, :utc_datetime_usec, null: false
    end

    create index(:context_mirror, [:state])

    # The commit fio last left each clone at, so it can tell when someone
    # else committed there.
    create table(:context_mirror_clones, primary_key: false) do
      add :path, :string, primary_key: true
      add :repo, :string
      add :head, :string
      add :updated_at, :utc_datetime_usec, null: false
    end
  end
end
