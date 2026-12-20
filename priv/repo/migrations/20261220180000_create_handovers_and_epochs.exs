defmodule Fio.Repo.Migrations.CreateHandoversAndEpochs do
  use Ecto.Migration

  def change do
    alter table(:owners) do
      add :epoch, :integer, null: false, default: 1
    end

    alter table(:owners_asks) do
      add :epoch, :integer, null: false, default: 1
    end

    # Interim handover-note store until Context lands (design.md, Session
    # rotation).
    create table(:handovers) do
      add :scope, :string, null: false
      add :subject, :string, null: false
      add :epoch, :integer
      add :note, :text, null: false
      add :written_by, :string, null: false
      add :inserted_at, :utc_datetime_usec, null: false
      add :applied_at, :utc_datetime_usec
      # The job whose prompt carried the note; delivered once it completes.
      add :carried_by_job, :string
      add :delivered_at, :utc_datetime_usec
    end

    create index(:handovers, [:scope, :subject, :inserted_at])
  end
end
