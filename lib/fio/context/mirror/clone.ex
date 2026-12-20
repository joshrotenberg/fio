defmodule Fio.Context.Mirror.Clone do
  @moduledoc false
  use Ecto.Schema

  # The commit fio last left a clone at.
  @primary_key {:path, :string, autogenerate: false}
  schema "context_mirror_clones" do
    field :repo, :string
    field :head, :string
    field :updated_at, :utc_datetime_usec
  end
end
