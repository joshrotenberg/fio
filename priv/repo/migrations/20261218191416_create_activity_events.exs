defmodule Fio.Repo.Migrations.CreateActivityEvents do
  use Ecto.Migration

  # Activity is append only: one row per event, ordered by seq.
  def change do
    create table(:activity_events, primary_key: false) do
      add :seq, :integer, primary_key: true
      add :at, :utc_datetime_usec, null: false
      add :node, :string, null: false
      add :facility, :string, null: false
      add :kind, :string, null: false
      add :subject, :string
      add :summary, :string, null: false
      add :ref, :string
    end

    create index(:activity_events, [:facility, :seq])
  end
end
