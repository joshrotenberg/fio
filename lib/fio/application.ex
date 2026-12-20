defmodule Fio.Application do
  # See https://elixir.hexdocs.pm/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    :ok = Fio.MCP.install!()
    :ok = Fio.Repo.prepare!()

    children = [
      FioWeb.Telemetry,
      Fio.Repo,
      {Ecto.Migrator, repos: Application.fetch_env!(:fio, :ecto_repos), skip: skip_migrations?()},
      {Phoenix.PubSub, name: Fio.PubSub},
      # Sample records for the screens until their facilities exist (package E).
      Fio.Fake.Store,
      Fio.MCP.executor_child_spec(),
      # Unlinked work whose crash must not take its caller down (doctor checks).
      {Task.Supervisor, name: Fio.TaskSupervisor},
      # The agent runner: gen_agent_server with its state in the data dir.
      Fio.Agents.Runtime,
      # Job changes into Activity.
      Fio.Agents.Feed,
      Fio.Agents.RequestsPruner,
      # Task questions and stops that fio did not see into Attention.
      Fio.Attention.Reconciler,
      # Durable Context entries into a context repository, when one is configured.
      Fio.Context.Mirror,
      # Start to serve requests, typically the last entry
      FioWeb.Endpoint
    ]

    # See https://elixir.hexdocs.pm/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Fio.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    FioWeb.Endpoint.config_change(changed, removed)
    :ok
  end

  defp skip_migrations? do
    # By default, sqlite migrations are run when using a release
    System.get_env("RELEASE_NAME") == nil
  end
end
