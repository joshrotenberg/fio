defmodule Fio.Agents.RuntimeTest do
  use ExUnit.Case, async: true

  alias Fio.Agents.Runtime

  @config [
    base: %{"backend" => "claude"},
    personas: %{
      "a" => %{"backend" => "claude"},
      "b" => %{"backend" => "codex"},
      "c" => %{}
    }
  ]

  test "every seed is kept when every backend is available" do
    seeds = Runtime.seeds(@config, ["claude", "codex"])
    assert seeds[:base]["backend"] == "claude"
    assert Map.keys(seeds[:personas]) == ["a", "b", "c"]
  end

  test "with one backend, other personas are skipped and the base falls back" do
    seeds = Runtime.seeds(@config, ["codex"])
    assert seeds[:base]["backend"] == "codex"
    # "c" has no backend of its own, so it follows the base.
    assert Map.keys(seeds[:personas]) == ["b", "c"]
  end

  test "enabled_backends limits the node to the backends listed" do
    seeds =
      Runtime.seeds(Keyword.put(@config, :enabled_backends, ["claude"]), ["claude", "codex"])

    assert Map.keys(seeds[:personas]) == ["a", "c"]
  end

  test "any gen_agent backend works, not only claude and codex" do
    config = [personas: %{"m" => %{"backend" => "mock"}}]
    assert %{"m" => _} = Runtime.seeds(config, ["mock"])[:personas]
  end
end
