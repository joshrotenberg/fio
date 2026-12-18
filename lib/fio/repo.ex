defmodule Fio.Repo do
  @moduledoc """
  The node's SQLite database. `config.exs` sets WAL with a full sync.
  """

  use Ecto.Repo,
    otp_app: :fio,
    adapter: Ecto.Adapters.SQLite3

  alias Exqlite.Sqlite3

  @doc """
  Switches the database to WAL from a single connection before the pool
  starts.

  Each pool connection sets `journal_mode` when it opens, and exqlite applies
  `busy_timeout` only afterwards. On a fresh database the switch to WAL takes
  an exclusive lock, so the connections that lose the race fail with
  "database is locked" and reconnect. WAL is stored in the file, so once it
  is set here the pool's own `journal_mode` pragma changes nothing and takes
  no lock.
  """
  @spec prepare!(keyword()) :: :ok
  def prepare!(config \\ Application.fetch_env!(:fio, __MODULE__)) do
    case Keyword.get(config, :database) do
      nil -> :ok
      ":memory:" -> :ok
      path -> set_wal!(path, Keyword.get(config, :journal_mode))
    end
  end

  defp set_wal!(path, :wal) do
    File.mkdir_p!(Path.dirname(path))
    {:ok, db} = Sqlite3.open(path)

    try do
      :ok = Sqlite3.set_busy_timeout(db, 5000)
      :ok = Sqlite3.execute(db, "PRAGMA journal_mode = WAL")
    after
      Sqlite3.close(db)
    end
  end

  defp set_wal!(_path, _mode), do: :ok
end
