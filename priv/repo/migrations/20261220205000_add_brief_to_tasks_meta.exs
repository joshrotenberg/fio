defmodule Fio.Repo.Migrations.AddBriefToTasksMeta do
  use Ecto.Migration

  # The brief a start rendered, so a retry with the same start key sends the
  # same prompt.
  def change do
    alter table(:tasks_meta) do
      add :brief, :text
    end
  end
end
