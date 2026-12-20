defmodule Fio.Repo.Migrations.CreateActivityFeed do
  use Ecto.Migration

  # The highest pruned seq, so a cursor from before it is refused
  # (resync_required) also after a restart.
  def change do
    create table(:activity_feed, primary_key: false) do
      add :id, :integer, primary_key: true
      add :pruned_through, :integer, null: false, default: 0
    end

    create index(:activity_events, [:at])
  end
end
