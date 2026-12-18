defmodule Fio.RepoTest do
  use ExUnit.Case, async: true

  alias Exqlite.Sqlite3

  @moduletag :tmp_dir

  test "prepare! leaves a fresh database in WAL mode", %{tmp_dir: dir} do
    path = Path.join([dir, "nested", "fio.db"])
    assert :ok = Fio.Repo.prepare!(database: path, journal_mode: :wal)
    assert journal_mode(path) == "wal"
    assert :ok = Fio.Repo.prepare!(database: path, journal_mode: :wal)
  end

  test "prepare! leaves other modes and in-memory databases alone", %{tmp_dir: dir} do
    path = Path.join(dir, "fio.db")
    assert :ok = Fio.Repo.prepare!(database: path, journal_mode: :delete)
    refute File.exists?(path)
    assert :ok = Fio.Repo.prepare!(database: ":memory:", journal_mode: :wal)
    assert :ok = Fio.Repo.prepare!(database: :memory, journal_mode: :wal)
  end

  defp journal_mode(path) do
    {:ok, db} = Sqlite3.open(path)
    {:ok, stmt} = Sqlite3.prepare(db, "PRAGMA journal_mode")
    {:row, [mode]} = Sqlite3.step(db, stmt)
    :ok = Sqlite3.release(db, stmt)
    :ok = Sqlite3.close(db)
    mode
  end
end
