defmodule Fio.Repo.Migrations.AddRequestHashes do
  use Ecto.Migration

  def change do
    # A hash of the request an idempotency key was first used with, so a
    # reuse of the key with a different request is refused, not replayed.
    alter table(:tasks_meta) do
      add :request_hash, :string
    end

    alter table(:owners_asks) do
      add :request_hash, :string
    end
  end
end
