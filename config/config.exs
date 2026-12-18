# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :fio,
  ecto_repos: [Fio.Repo],
  # Facilities this node serves. Each is one module using Fio.Facility; its
  # tools appear over MCP and in docs/fio2/tools.md.
  facilities: [Fio.Nodes, Fio.Activity],
  generators: [timestamp_type: :utc_datetime]

# Configure the endpoint
# SQLite in WAL mode with a full sync on commit, so an event or record that a
# call reported is still there after a power loss, not only after a restart.
config :fio, Fio.Repo, journal_mode: :wal, synchronous: :full

config :fio, FioWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: FioWeb.ErrorHTML, json: FioWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: Fio.PubSub,
  live_view: [signing_salt: "IA9qxgJ/"]

# Configure LiveView
config :phoenix_live_view,
  # the attribute set on all root tags. Used for Phoenix.LiveView.ColocatedCSS.
  root_tag_attribute: "phx-r"

# Configure Elixir's Logger
config :logger, :default_formatter,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
