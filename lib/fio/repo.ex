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
  no write lock. Closing this connection also checkpoints any WAL left by a
  crash. `config.exs` also sets `busy_timeout` as a custom pragma, which
  exqlite applies before `journal_mode`, for the short read each connection
  still makes and for paths that start the repo without this step.
  """
  @spec prepare!(keyword()) :: :ok
  def prepare!(config \\ Application.fetch_env!(:fio, __MODULE__)) do
    # ecto_sqlite3 defaults journal_mode to :wal, so an absent key means WAL.
    database = Keyword.get(config, :database)

    if Keyword.get(config, :journal_mode, :wal) == :wal and file_backed?(database) do
      set_wal!(database)
    else
      :ok
    end
  end

  defp file_backed?(nil), do: false
  defp file_backed?(:memory), do: false
  defp file_backed?(":memory:"), do: false

  defp file_backed?("file:" <> rest),
    do: not (String.starts_with?(rest, ":memory:") or rest =~ ~r/[?&]mode=memory(&|$)/)

  defp file_backed?(path) when is_binary(path), do: true

  defp set_wal!(database) do
    File.mkdir_p!(directory(database))

    db =
      case Sqlite3.open(database) do
        {:ok, db} -> db
        {:error, reason} -> raise "could not open #{database}: #{inspect(reason)}"
      end

    try do
      :ok = Sqlite3.set_busy_timeout(db, 5000)

      case query_one(db, "PRAGMA main.journal_mode = WAL") do
        "wal" -> :ok
        mode -> raise "#{database} could not enter WAL mode; SQLite kept #{inspect(mode)}"
      end
    after
      Sqlite3.close(db)
    end
  end

  # The same directory exqlite creates before it opens a database.
  defp directory("file:" <> _ = uri) do
    case URI.parse(uri) do
      %{path: path} when is_binary(path) -> Path.dirname(path)
      _ -> raise "no path in #{inspect(uri)}"
    end
  end

  defp directory(path), do: Path.dirname(path)

  defp query_one(db, sql) do
    {:ok, stmt} = Sqlite3.prepare(db, sql)

    try do
      {:row, [value]} = Sqlite3.step(db, stmt)
      value
    after
      Sqlite3.release(db, stmt)
    end
  end
end
