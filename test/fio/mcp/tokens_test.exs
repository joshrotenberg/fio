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

  test "maps a presented token to its level" do
    tokens = %{
      admin: String.duplicate("a", 20),
      scoped: String.duplicate("s", 20),
      runner: String.duplicate("r", 20)
    }

    assert Tokens.access_for(tokens, String.duplicate("s", 20)) == {:ok, :scoped}
    assert Tokens.access_for(tokens, "x") == :error
  end
end
