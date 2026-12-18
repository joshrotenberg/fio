import Config

# No force_ssl: a laptop release serves plain HTTP on loopback, and a Sprite
# terminates TLS at its own proxy. See config/runtime.exs.

config :logger, level: :info

# Runtime production configuration, including reading
# of environment variables, is done on config/runtime.exs.
