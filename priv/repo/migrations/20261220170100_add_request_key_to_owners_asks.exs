defmodule Fio.Repo.Migrations.AddRequestKeyToOwnersAsks do
  use Ecto.Migration

  def change do
    # The idempotency key an ask was made with, so a repeat returns the
    # first ask without sending the prompt again.
    alter table(:owners_asks) do
      add :request_key, :string
    end

    create unique_index(:owners_asks, [:request_key])
  end
end
