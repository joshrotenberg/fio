defmodule Fio.MixProject do
  use Mix.Project

  def project do
    [
      app: :fio,
      version: "0.1.0",
      elixir: "~> 1.20",
      elixirc_paths: elixirc_paths(Mix.env()),
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      deps: deps(),
      dialyzer: [
        plt_local_path: "priv/plts",
        plt_core_path: "priv/plts",
        plt_add_apps: [:mix, :ex_unit]
      ],
      compilers: [:phoenix_live_view] ++ Mix.compilers(),
      listeners: [Phoenix.CodeReloader],
      releases: [
        fio: [include_executables_for: [:unix], applications: [runtime_tools: :permanent]]
      ]
    ]
  end

  # Configuration for the OTP application.
  #
  # Type `mix help compile.app` for more information.
  def application do
    [
      mod: {Fio.Application, []},
      extra_applications: [:logger, :runtime_tools]
    ]
  end

  def cli do
    [
      preferred_envs: [quality: :test, "quality.types": :dev]
    ]
  end

  # Specifies which paths to compile per environment.
  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_), do: ["lib"]

  # Specifies your project dependencies.
  #
  # Type `mix help deps` for examples and options.
  defp deps do
    [
      {:phoenix, "~> 1.8.19"},
      {:phoenix_ecto, "~> 4.5"},
      {:ecto_sql, "~> 3.13"},
      {:ecto_sqlite3, ">= 0.0.0"},
      {:phoenix_html, "~> 4.1"},
      {:phoenix_live_reload, "~> 1.2", only: :dev},
      {:phoenix_live_view, "~> 1.2.0"},
      {:lazy_html, ">= 0.1.0", only: :test},
      {:telemetry_metrics, "~> 1.0"},
      {:telemetry_poller, "~> 1.0"},
      {:jason, "~> 1.2"},
      {:bandit, "~> 1.14"},
      {:snodo, "~> 0.5.0"},
      {:snodo_plug, "~> 0.5.0"},
      # The agent runner (package B). Not on Hex: pinned to a commit of main.
      {:gen_agent_server,
       github: "genagent/gen_agent_server", ref: "332d555d9d99ece5e4d6e98a4af692fdddf9c84b"},
      {:gen_agent_claude, "~> 0.9.0"},
      {:gen_agent_codex, "~> 0.11.1"},
      # Process-group kill for Claude turns (interrupt, watchdog, stop).
      {:forcola, "~> 0.12"},
      {:credo, "~> 1.7", only: [:dev, :test], runtime: false},
      {:dialyxir, "~> 1.4", only: [:dev, :test], runtime: false}
    ]
  end

  # Aliases are shortcuts or tasks specific to the current project.
  # For example, to install project dependencies and perform other setup tasks, run:
  #
  #     $ mix setup
  #
  # See the documentation for `Mix` for more info on aliases.
  defp aliases do
    [
      setup: ["deps.get", "ecto.setup"],
      "ecto.setup": ["ecto.create", "ecto.migrate", "run priv/repo/seeds.exs"],
      "ecto.reset": ["ecto.drop", "ecto.setup"],
      test: ["ecto.create --quiet", "ecto.migrate --quiet", "test"],
      # The gate (Elixir project standard, row 14). CI runs exactly this.
      # compile --force: an incremental compile can hide warnings in files it
      # already built.
      quality: [
        "hex.audit",
        "deps.unlock --check-unused",
        "format --check-formatted",
        "compile --force --warnings-as-errors",
        "credo --strict",
        "test --warnings-as-errors"
      ],
      "quality.types": ["fio.tools --check", "dialyzer"]
    ]
  end
end
