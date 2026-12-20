defmodule Fio.Repo.Migrations.CreateOwnersTables do
  use Ecto.Migration

  def change do
    create table(:owners, primary_key: false) do
      add :name, :string, primary_key: true
      add :kind, :string, null: false
      add :subject, :string, null: false
      add :checkouts, {:array, :string}, null: false, default: []
      add :persona, :string, null: false
      add :agent, :string, null: false
      add :state, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
      add :updated_at, :utc_datetime_usec, null: false
    end

    # One row per owners_ask: who made the call and the tags it carried.
    create table(:owners_asks, primary_key: false) do
      add :job_id, :string, primary_key: true
      add :owner, :string, null: false
      add :tags, {:array, :string}, null: false, default: []
      add :started_by, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
    end

    create index(:owners_asks, [:owner, :inserted_at])
  end
end
