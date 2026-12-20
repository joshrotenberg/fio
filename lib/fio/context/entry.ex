defmodule Fio.Context.Entry do
  @moduledoc false
  use Ecto.Schema

  @type t :: %__MODULE__{}

  @primary_key {:id, :string, autogenerate: false}
  schema "context_entries" do
    field :scope, :string
    field :scope_id, :string
    field :parent, :string
    field :kind, :string
    field :text, :string
    field :author, :string
    # An owner's handover note: shown to the owner's next session only,
    # never in briefs.
    field :handover, :boolean, default: false
    field :revision, :integer, default: 1
    field :inserted_at, :utc_datetime_usec
    field :updated_at, :utc_datetime_usec
  end

  @spec to_data(t()) :: map()
  def to_data(%__MODULE__{} = e) do
    %{
      "id" => Fio.Node.id("context", e.id),
      "scope" => e.scope,
      "scope_id" => e.scope_id,
      "kind" => e.kind,
      "text" => e.text,
      "author" => e.author,
      "revision" => e.revision,
      "handover" => e.handover,
      "at" => DateTime.to_iso8601(e.updated_at)
    }
  end
end
