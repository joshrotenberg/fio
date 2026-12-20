import Config

# Configure your database
#
# The MIX_TEST_PARTITION environment variable can be used
# to provide built-in test partitioning in CI environment.
# Run `mix help test` for more information.
config :fio, Fio.Repo,
  database: Path.expand("../fio_test.db", __DIR__),
  pool_size: 5,
  pool: Ecto.Adapters.SQL.Sandbox

# We don't run a server during test. If one is required,
# you can enable the server option below.
config :fio, FioWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "Km7qc9FPRLIT9x2c70ct88iwyxLd/IHiKCR8fgriFQJhlgo/Wq5tNAE1WY5KOsFI",
  server: false

# Print only warnings and errors during test
config :logger, level: :warning

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

# Enable helpful, but potentially expensive runtime checks
config :phoenix_live_view,
  enable_expensive_runtime_checks: true

# Sort query params output of verified routes for robust url comparisons
config :phoenix,
  sort_verified_routes_query_params: true

# Node identity and MCP tokens for tests. The data directory is per run.
config :fio,
  node_name: "test-node",
  facilities: [
    Fio.Nodes,
    Fio.Activity,
    Fio.Agents,
    Fio.Owners,
    Fio.Tasks,
    Fio.Tasks.Report,
    Fio.Policy,
    Fio.Context,
    Fio.Attention,
    Fio.System,
    Fio.Test.Sample
  ],
  data_dir: Path.join(System.tmp_dir!(), "fio-test-#{System.os_time()}")

config :fio, Fio.MCP,
  allowed_origins: ["http://localhost:4002"],
  # The endpoint's defaults: loopback only, so the screens are not read-only.
  # Screen tests use FioWeb.ConnCase.local_conn/0 (localhost:4002).
  allowed_hosts: ["localhost:4002", "127.0.0.1:4002", "[::1]:4002"],
  tokens: %{
    admin: "test-admin-token-0000000000",
    scoped: "test-scoped-token-000000000",
    runner: "test-runner-token-000000000"
  },
  # A scoped principal: reaches runner_access agents labelled as its tasks,
  # and may run the claude-builder persona.
  principals: %{
    "owner-a" => %{
      "token" => "test-owner-a-token-00000000",
      "scope" => %{
        "agent_labels" => %{"fio.parent" => "owner-a"},
        "personas" => ["claude-builder"]
      }
    }
  }

# No test reaches a provider: `claude` and `codex` on PATH are stand-ins, set
# here so the PATH is in place before the application starts. See
# test/support/fake_providers.ex.
fake_provider_dir = Path.join(System.tmp_dir!(), "fio-fake-providers-#{System.os_time()}")
File.mkdir_p!(fake_provider_dir)
System.put_env("FIO_FAKE_PROVIDER_DIR", fake_provider_dir)
System.put_env("FIO_FAKE_PROVIDER_LOG", Path.join(fake_provider_dir, "calls.log"))

System.put_env(
  "PATH",
  Path.expand("../test/support/fake_providers/bin", __DIR__) <> ":" <> System.get_env("PATH", "")
)

# Agents run on a fake backend registered under both provider names, so the
# configured personas load and no test starts a provider.
config :fio, Fio.Agents,
  backends: %{
    "claude" => %{module: Fio.Test.FakeAgentBackend},
    "codex" => %{module: Fio.Test.FakeAgentBackend}
  },
  # Tests read the feed with Fio.Agents.Feed.sync/0.
  feed: [interval: 3_600_000]

# Tests reconcile Attention with Fio.Attention.Reconciler.run/0.
config :fio, Fio.Attention.Reconciler, interval: 3_600_000
