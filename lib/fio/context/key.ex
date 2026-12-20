defmodule Fio.Context.Key do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:key_hash, :string, autogenerate: false}
  schema "context_keys" do
    field :scope, :string
    field :scope_id, :string
    field :inserted_at, :utc_datetime_usec
    field :revoked_at, :utc_datetime_usec
  end
end
