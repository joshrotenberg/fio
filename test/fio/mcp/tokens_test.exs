defmodule Fio.MCP.TokensTest do
  use ExUnit.Case, async: true

  alias Fio.MCP.Tokens

  @moduletag :tmp_dir

  test "creates a private token file on first load and reuses it", %{tmp_dir: dir} do
    path = Tokens.path(dir)
    first = Tokens.load_file!(path)

    assert %{mode: mode} = File.stat!(path)
    assert Bitwise.band(mode, 0o777) == 0o600
    assert Tokens.load_file!(path) == first
    assert length(Enum.uniq(Map.values(first))) == 3
  end

  test "refuses a token file other users can read", %{tmp_dir: dir} do
    path = Tokens.path(dir)
    Tokens.load_file!(path)
    File.chmod!(path, 0o644)
    assert_raise ArgumentError, ~r/readable by other users/, fn -> Tokens.load_file!(path) end
  end

  test "a new data directory is made private", %{tmp_dir: dir} do
    path = Path.join([dir, "fresh", "tokens.json"])
    Tokens.load_file!(path)
    assert Bitwise.band(File.stat!(Path.dirname(path)).mode, 0o777) == 0o700
    assert File.ls!(Path.dirname(path)) == ["tokens.json"]
  end

  test "concurrent first starts agree on one set of tokens", %{tmp_dir: dir} do
    path = Path.join([dir, "race", "tokens.json"])

    results =
      1..8
      |> Task.async_stream(fn _ -> Tokens.load_file!(path) end)
      |> Enum.map(fn {:ok, t} -> t end)

    assert results |> Enum.uniq() |> length() == 1
  end

  test "maps a presented token to its level" do
    tokens = %{
      admin: String.duplicate("a", 20),
      scoped: String.duplicate("s", 20),
      runner: String.duplicate("r", 20)
    }

    assert Tokens.access_for(tokens, String.duplicate("s", 20)) == {:ok, :scoped, "scoped"}
    assert Tokens.access_for(tokens, "x") == :error
  end
end
