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
  no lock. Closing this connection also checkpoints any WAL left by a crash,
  so the pool does not race to recover it either.
  """
  @spec prepare!(keyword()) :: :ok
  def prepare!(config \\ Application.fetch_env!(:fio, __MODULE__)) do
    case Keyword.get(config, :database) do
      nil -> :ok
      ":memory:" -> :ok
      :memory -> :ok
      path -> set_wal!(path, Keyword.get(config, :journal_mode))
    end
  end

  defp set_wal!(path, :wal) do
    # A file: URI names its own location; SQLite creates the file, not the
    # directory, so only a plain path gets its directory made here.
    unless String.starts_with?(path, "file:"), do: File.mkdir_p!(Path.dirname(path))
    {:ok, db} = Sqlite3.open(path)

    try do
      :ok = Sqlite3.set_busy_timeout(db, 5000)

      case query_one(db, "PRAGMA main.journal_mode = WAL") do
        "wal" -> :ok
        mode -> raise "#{path} could not enter WAL mode; SQLite kept #{inspect(mode)}"
      end
    after
      Sqlite3.close(db)
    end
  end

  defp query_one(db, sql) do
    {:ok, stmt} = Sqlite3.prepare(db, sql)

    try do
      {:row, [value]} = Sqlite3.step(db, stmt)
      value
    after
      Sqlite3.release(db, stmt)
    end
  end

  defp set_wal!(_path, _mode), do: :ok
end
