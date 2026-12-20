defmodule Fio.Owners.Ask do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:job_id, :string, autogenerate: false}
  schema "owners_asks" do
    field :owner, :string
    field :tags, {:array, :string}, default: []
    field :request_key, :string
    field :request_hash, :string
    field :started_by, :string
    field :inserted_at, :utc_datetime_usec
  end

  def to_data(%__MODULE__{} = a) do
    %{
      "job_id" => a.job_id,
      "owner" => a.owner,
      "tags" => a.tags,
      "started_by" => a.started_by,
      "at" => DateTime.to_iso8601(a.inserted_at)
    }
  end
end
