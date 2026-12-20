defmodule Fio.Repo.Migrations.CreateAttentionItems do
  use Ecto.Migration

  # Asks and Gates waiting on Josh (design.md, Attention). Settled items stay,
  # so the owner that raised one can read its outcome.
  def change do
    create table(:attention_items, primary_key: false) do
      add :id, :string, primary_key: true
      add :kind, :string, null: false
      add :from, :string, null: false
      add :question, :text
      add :action, :text
      add :context, :text
      add :options, :text
      add :if_unanswered, :text
      add :risk, :string
      add :state, :string, null: false
      add :answer, :text
      add :reason, :text
      add :decided_by, :string
      add :at, :utc_datetime_usec, null: false
      add :settled_at, :utc_datetime_usec
      # attention_ask's idempotency: the caller and its key, hashed, and the
      # request it was first used with.
      add :request_key, :string
      add :request_hash, :string
    end

    create unique_index(:attention_items, [:request_key])

    create index(:attention_items, [:state, :at])
    create index(:attention_items, [:from, :state])
  end
end
