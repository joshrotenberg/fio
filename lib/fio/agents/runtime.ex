defmodule Fio.Agents.Runtime do
  @moduledoc false
  # Starts the embedded gen_agent_server instance under fio's tree, with its
  # agent state and job log in the node's data directory. Configuration is
  # `config :fio, Fio.Agents` (see config/config.exs).

  require Logger

  @server Fio.AgentServer

  # fio's own tokens never reach an agent's environment (gen_agent_server
  # already scrubs its own token variables).
  @scrub_env ~w(FIO_ADMIN_TOKEN FIO_SCOPED_TOKEN FIO_RUNNER_TOKEN)

  @passthrough [
    :base,
    :personas,
    :backends,
    :max_concurrent,
    :max_concurrent_per_backend,
    :max_agents,
    :max_ephemeral,
    :job_ttl_ms,
    :max_jobs,
    :max_pending
  ]

  @doc "The gen_agent_server instance name every facade call is addressed to."
  @spec server() :: atom()
  def server, do: @server

  @doc """
  The base layer and seed personas for the backends this node has. fio names
  no provider: a seed persona whose backend is not available (its package is
  not installed, or `:enabled_backends` leaves it out) is skipped, and the
  base backend falls back to the first available one. So a node runs with
  Claude only, Codex only, or any one gen_agent backend.
  """
  @spec seeds(keyword(), [String.t()]) :: keyword()
  def seeds(config, available) do
    enabled =
      case Keyword.get(config, :enabled_backends) do
        nil -> available
        list -> Enum.filter(list, &(&1 in available))
      end
      |> Enum.sort()

    base = Keyword.get(config, :base, %{})

    base =
      if base["backend"] in enabled or enabled == [],
        do: base,
        else: Map.put(base, "backend", hd(enabled))

    personas =
      for {name, persona} <- Keyword.get(config, :personas, %{}),
          (persona["backend"] || base["backend"]) in enabled,
          into: %{},
          do: {name, persona}

    for {name, _} <- Keyword.get(config, :personas, %{}), not Map.has_key?(personas, name) do
      Logger.info("agents: persona #{name} skipped, its backend is not available")
    end

    [base: base, personas: personas]
  end

  @doc "Where the agent state file and the job log live."
  @spec paths() :: %{state: String.t(), jobs: String.t()}
  def paths do
    dir = Path.join(Fio.Node.data_dir(), "agents")
    %{state: Path.join(dir, "agents.json"), jobs: Path.join(dir, "jobs.jsonl")}
  end

  @doc false
  @spec child_spec(keyword()) :: Supervisor.child_spec()
  def child_spec(_opts) do
    paths = paths()
    File.mkdir_p!(Path.dirname(paths.state))
    File.chmod!(Path.dirname(paths.state), 0o700)

    config = Application.get_env(:fio, Fio.Agents, [])

    available =
      config |> Keyword.get(:backends, %{}) |> GenAgentServer.Backends.registry() |> Map.keys()

    opts =
      config
      |> Keyword.take(@passthrough)
      |> Keyword.merge(seeds(config, available))
      |> Keyword.merge(
        name: @server,
        store: {GenAgentServer.Store.File, path: paths.state},
        job_store: {GenAgentServer.JobStore.File, path: paths.jobs},
        scrub_env: @scrub_env ++ Keyword.get(config, :scrub_env, [])
      )

    GenAgentServer.child_spec(opts)
  end
end
