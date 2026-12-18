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

  test "journal_mode defaults to WAL, as in ecto_sqlite3", %{tmp_dir: dir} do
    path = Path.join(dir, "fio.db")
    assert :ok = Fio.Repo.prepare!(database: path)
    assert journal_mode(path) == "wal"
  end

  test "a file: URI gets its directory and WAL", %{tmp_dir: dir} do
    path = Path.join([dir, "uri", "fio.db"])
    assert :ok = Fio.Repo.prepare!(database: "file:#{path}?mode=rwc")
    assert journal_mode(path) == "wal"
  end

  test "in-memory URIs are left alone" do
    assert :ok = Fio.Repo.prepare!(database: "file::memory:?cache=shared")
    assert :ok = Fio.Repo.prepare!(database: "file:mem1?mode=memory&cache=shared")
  end

  # The race itself: a pool connection opening while another connection
  # holds a write lock. On a fresh file the switch to WAL fails at once.
  test "after prepare!, a connection opens while another holds a write lock",
       %{tmp_dir: dir} do
    fresh = Path.join(dir, "fresh.db")
    holder = hold_write_lock(fresh)
    assert {:error, _} = Exqlite.Connection.connect(database: fresh, journal_mode: :wal)
    Sqlite3.close(holder)

    prepared = Path.join(dir, "prepared.db")
    :ok = Fio.Repo.prepare!(database: prepared)
    holder = hold_write_lock(prepared)
    assert {:ok, conn} = Exqlite.Connection.connect(database: prepared, journal_mode: :wal)
    Exqlite.Connection.disconnect(:done, conn)
    Sqlite3.close(holder)
  end

  defp hold_write_lock(path) do
    {:ok, db} = Sqlite3.open(path)
    :ok = Sqlite3.execute(db, "BEGIN IMMEDIATE")
    db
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
