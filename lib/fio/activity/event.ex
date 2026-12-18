defmodule Fio.Activity.Event do
  @moduledoc false
  use Ecto.Schema

  import Ecto.Changeset

  @primary_key {:seq, :id, autogenerate: true}
  schema "activity_events" do
    field :at, :utc_datetime_usec
    field :node, :string
    field :facility, :string
    field :kind, :string
    field :subject, :string
    field :summary, :string
    field :ref, :string
  end

  @fields [:at, :node, :facility, :kind, :subject, :summary, :ref]

  def changeset(event, attrs) do
    event
    |> cast(attrs, @fields)
    |> validate_required([:at, :node, :facility, :kind, :summary])
    |> validate_length(:summary, max: 500)
  end

  @doc "The event as plain data, in the design's record shape."
  def to_data(%__MODULE__{} = e) do
    %{
      "seq" => e.seq,
      "at" => DateTime.to_iso8601(e.at),
      "node" => e.node,
      "facility" => e.facility,
      "kind" => e.kind,
      "subject" => e.subject,
      "summary" => e.summary,
      "ref" => e.ref
    }
  end
end
