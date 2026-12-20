defmodule Fio.Handovers.Handover do
  @moduledoc false
  use Ecto.Schema

  @type t :: %__MODULE__{}

  schema "handovers" do
    field :scope, :string
    field :subject, :string
    field :epoch, :integer
    field :note, :string
    field :written_by, :string
    field :inserted_at, :utc_datetime_usec
    field :applied_at, :utc_datetime_usec
    field :carried_by_job, :string
    field :delivered_at, :utc_datetime_usec
  end

  def to_data(nil), do: nil

  def to_data(%__MODULE__{} = h) do
    %{
      "scope" => h.scope,
      "subject" => h.subject,
      "epoch" => h.epoch,
      "note" => h.note,
      "written_by" => h.written_by,
      "at" => iso(h.inserted_at),
      "applied_at" => iso(h.applied_at),
      "carried_by_job" => h.carried_by_job,
      "delivered_at" => iso(h.delivered_at)
    }
  end

  defp iso(nil), do: nil
  defp iso(at), do: DateTime.to_iso8601(at)
end
