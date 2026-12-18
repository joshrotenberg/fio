# Credo configuration (Elixir project standard, row 12). Credo's default
# checks, run strict. `mix quality` runs `mix credo --strict`.
%{
  configs: [
    %{
      name: "default",
      files: %{
        included: ["lib/", "test/"],
        excluded: [~r"/_build/", ~r"/deps/", ~r"/node_modules/"]
      },
      plugins: [],
      requires: [],
      strict: true,
      parse_timeout: 5000,
      color: true
    }
  ]
}
