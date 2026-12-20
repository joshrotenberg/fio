defmodule Fio.Tasks.Meta do
  @moduledoc false
  use Ecto.Schema

  @primary_key {:task_id, :string, autogenerate: false}
  schema "tasks_meta" do
    field :started_by, :string
    field :report_key_hash, :string
    field :inserted_at, :utc_datetime_usec
  end
end
