import Config

# config/runtime.exs is executed for all environments, including
# during releases. It is executed after compilation and before the
# system starts, so it is typically used to load production configuration
# and secrets from environment variables or elsewhere. Do not define
# any compile-time configuration in here, as it won't be applied.
# The block below contains prod specific runtime configuration.

# ## Using releases
#
# If you use `mix release`, you need to explicitly enable the server
# by passing the PHX_SERVER=true when you start it:
#
#     PHX_SERVER=true bin/fio start
#
# Alternatively, you can use `mix phx.gen.release` to generate a `bin/server`
# script that automatically sets the env var above.
# Node identity: FIO_NODE_NAME, else configuration, else the short host name.
default_node_name = fn ->
  {:ok, host} = :inet.gethostname()

  host
  |> to_string()
  |> String.split(".")
  |> hd()
  |> String.downcase()
  |> String.replace(~r/[^a-z0-9-]+/, "-")
  |> String.trim("-")
  |> String.slice(0, 63)
  |> case do
    "" -> "local"
    name -> name
  end
end

config :fio,
  node_name:
    System.get_env("FIO_NODE_NAME") || Application.get_env(:fio, :node_name) ||
      default_node_name.()

# Where the node keeps its files: FIO_DATA_DIR, else ~/.fio for a release.
release_data_dir = Path.expand(System.get_env("FIO_DATA_DIR") || "~/.fio")

cond do
  System.get_env("FIO_DATA_DIR") -> config :fio, data_dir: release_data_dir
  config_env() == :prod -> config :fio, data_dir: release_data_dir
  true -> :ok
end

# A clone of a context repository to mirror durable Context entries into.
if repo = System.get_env("FIO_CONTEXT_REPO") do
  config :fio, Fio.Context.Mirror, path: repo
end

if origins = System.get_env("FIO_ALLOWED_ORIGINS") do
  config :fio, Fio.MCP, allowed_origins: String.split(origins, ",", trim: true)
end

if hosts = System.get_env("FIO_ALLOWED_HOSTS") do
  config :fio, Fio.MCP, allowed_hosts: String.split(hosts, ",", trim: true)
end

if System.get_env("PHX_SERVER") do
  config :fio, FioWeb.Endpoint, server: true
end

if config_env() != :test do
  config :fio, FioWeb.Endpoint, http: [port: String.to_integer(System.get_env("PORT", "4747"))]
end

if config_env() == :dev do
  # Reload browser tabs when matching files change.
  config :fio, FioWeb.Endpoint,
    live_reload: [
      # Server logs are not streamed to the browser console.
      web_console_logger: false,
      patterns: [
        # Static assets, except user uploads
        ~r"priv/static/(?!uploads/).*\.(js|css|png|jpeg|jpg|gif|svg)$"E,
        # Router, Controllers, LiveViews and LiveComponents
        ~r"lib/fio_web/router\.ex$"E,
        ~r"lib/fio_web/(controllers|live|components)/.*\.(ex|heex)$"E
      ]
    ]
end

if config_env() == :prod do
  # Everything the node keeps lives in its data directory (default ~/.fio):
  # the database, the MCP tokens and the cookie signing secret. Nothing else
  # needs to be set to start a release on the laptop.
  data_dir = release_data_dir

  config :fio, Fio.Repo,
    database: System.get_env("DATABASE_PATH") || Path.join(data_dir, "fio.db"),
    pool_size: String.to_integer(System.get_env("POOL_SIZE") || "5")

  # The data directory holds the database, the MCP tokens and the signing
  # secret, so it must be private: created 0700, and refused at boot if
  # group or other can read, write or enter it.
  unless File.dir?(data_dir) do
    File.mkdir_p!(data_dir)
    File.chmod!(data_dir, 0o700)
  end

  private! = fn path ->
    mode = Bitwise.band(File.stat!(path).mode, 0o777)

    if Bitwise.band(mode, 0o077) != 0 do
      raise "#{path} has mode #{Integer.to_string(mode, 8)}; fio needs it private to its user " <>
              "(chmod 700 for the directory, 600 for files)"
    end
  end

  private!.(data_dir)

  # SECRET_KEY_BASE, else a secret generated once into the data directory
  # (0600, published with a hard link so concurrent first starts agree).
  secret_key_base =
    System.get_env("SECRET_KEY_BASE") ||
      (
        path = Path.join(data_dir, "secret_key_base")

        unless File.exists?(path) do
          suffix = :crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false)
          tmp = Path.join(data_dir, ".secret_key_base.#{suffix}.tmp")

          try do
            File.write!(tmp, "", [:exclusive])
            File.chmod!(tmp, 0o600)
            File.write!(tmp, :crypto.strong_rand_bytes(48) |> Base.encode64())

            case :file.make_link(tmp, path) do
              :ok -> :ok
              {:error, :eexist} -> :ok
            end
          after
            File.rm(tmp)
          end
        end

        private!.(path)
        path |> File.read!() |> String.trim()
      )

  # Laptop default: http://localhost:PORT on loopback. For a node behind a
  # TLS proxy (a Sprite), set PHX_HOST to its public name and FIO_BIND=0.0.0.0
  # or :: as the proxy needs.
  port = String.to_integer(System.get_env("PORT", "4747"))

  url =
    case System.get_env("PHX_HOST") do
      nil -> [host: "localhost", port: port, scheme: "http"]
      host -> [host: host, port: 443, scheme: "https"]
    end

  {:ok, bind} = System.get_env("FIO_BIND", "127.0.0.1") |> to_charlist() |> :inet.parse_address()

  config :fio, FioWeb.Endpoint,
    url: url,
    http: [ip: bind, port: port],
    secret_key_base: secret_key_base

  # Beyond loopback, and until M3 sign-in, the screens show but never settle.
  loopback? =
    case bind do
      {127, _, _, _} -> true
      {0, 0, 0, 0, 0, 0, 0, 1} -> true
      _ -> false
    end

  config :fio, :screens_read_only, not loopback?

  # ## SSL Support
  #
  # To get SSL working, you will need to add the `https` key
  # to your endpoint configuration:
  #
  #     config :fio, FioWeb.Endpoint,
  #       https: [
  #         ...,
  #         port: 443,
  #         cipher_suite: :strong,
  #         keyfile: System.get_env("SOME_APP_SSL_KEY_PATH"),
  #         certfile: System.get_env("SOME_APP_SSL_CERT_PATH")
  #       ]
  #
  # The `cipher_suite` is set to `:strong` to support only the
  # latest and more secure SSL ciphers. This means old browsers
  # and clients may not be supported. You can set it to
  # `:compatible` for wider support.
  #
  # `:keyfile` and `:certfile` expect an absolute path to the key
  # and cert in disk or a relative path inside priv, for example
  # "priv/ssl/server.key". For all supported SSL configuration
  # options, see https://plug.hexdocs.pm/Plug.SSL.html#configure/1
  #
  # We also recommend setting `force_ssl` in your config/prod.exs,
  # ensuring no data is ever sent via http, always redirecting to https:
  #
  #     config :fio, FioWeb.Endpoint,
  #       force_ssl: [hsts: true]
  #
  # Check `Plug.SSL` for all available options in `force_ssl`.
end
