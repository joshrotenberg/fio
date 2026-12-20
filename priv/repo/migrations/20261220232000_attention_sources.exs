defmodule Fio.Repo.Migrations.AttentionSources do
  use Ecto.Migration

  # Automatic items: what raised them (source and subject, at most one open
  # per pair), the owner they concern, the question an answer is bound to,
  # and the last failed delivery.
  def change do
    alter table(:attention_items) do
      add :source, :string
      add :subject, :string
      add :owner, :string
      add :expected, :text
      add :error, :text
    end

    create unique_index(:attention_items, [:source, :subject],
             where: "state = 'open' AND source IS NOT NULL",
             name: :attention_items_open_source
           )

    create index(:attention_items, [:owner, :state])
  end
end
