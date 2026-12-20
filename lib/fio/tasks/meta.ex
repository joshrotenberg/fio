defmodule Fio.Tasks.Meta do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:start_key_hash, :string, autogenerate: false}
  schema "tasks_meta" do
    field :task_id, :string
    field :started_by, :string
    field :request_hash, :string
    field :brief, :string
    field :inserted_at, :utc_datetime_usec
  end
end
