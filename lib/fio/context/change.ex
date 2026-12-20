defmodule Fio.Context.Change do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:seq, :id, autogenerate: true}
  schema "context_changes" do
    field :entry_id, :string
    field :revision, :integer
    field :scope, :string
    field :scope_id, :string
    field :parent, :string
    field :kind, :string
    field :text, :string
    field :author, :string
    field :handover, :boolean, default: false
    field :at, :utc_datetime_usec
  end
end
