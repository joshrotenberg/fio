defmodule Fio.Context.Mirror.Row do
  @moduledoc false
  use Ecto.Schema

  @type t :: %__MODULE__{}

  # One mirrored entry: where its file is, what fio last wrote there and
  # whether that reached the remote.
  @primary_key {:entry_id, :string, autogenerate: false}
  schema "context_mirror" do
    field :repo, :string
    field :path, :string
    # pending | committed | pushed | conflict
    field :state, :string
    # The entry revision last written to the file (0 before the first).
    field :revision, :integer, default: 0
    # A hash of the text fio last wrote or read back, to spot a repository edit.
    field :written_hash, :string
    # The file's front matter status, as last read.
    field :file_status, :string
    field :error, :string
    field :updated_at, :utc_datetime_usec
  end

  @spec to_data(t() | nil) :: map() | nil
  def to_data(nil), do: nil

  def to_data(%__MODULE__{} = r),
    do: %{
      "state" => r.state,
      "path" => r.path,
      "file_status" => r.file_status,
      "error" => r.error
    }
end
