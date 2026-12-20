defmodule Fio.Agents.Runtime do
  @moduledoc false
  # Starts the embedded gen_agent_server instance under fio's tree, with its
  # agent state and job log in the node's data directory. Configuration is
  # `config :fio, Fio.Agents` (see config/config.exs).

  alias Fio.MCP.Tokens
  alias GenAgentServer.Scope

  require Logger

  @server Fio.AgentServer

  # fio's own tokens never reach an agent's environment (gen_agent_server
  # already scrubs its own token variables).
  # FIO_MCP_TOKEN is the connection token a Codex agent is given explicitly
  # (Fio.Agents.Connection); explicit env wins over this list.
  @scrub_env ~w(FIO_ADMIN_TOKEN FIO_SCOPED_TOKEN FIO_RUNNER_TOKEN FIO_MCP_TOKEN)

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
    :max_pending,
    :max_delegation_depth,
    :max_delegation_children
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
    enabled = enabled(config, available)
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

  @doc "The backends this node runs: installed and not left out by `:enabled_backends`."
  @spec enabled_backends() :: [String.t()]
  def enabled_backends, do: enabled(config(), available(config()))

  @doc "The backend of the base layer, the one a persona without its own resolves to."
  @spec base_backend() :: String.t() | nil
  def base_backend do
    config = config()
    seeds(config, available(config))[:base]["backend"]
  end

  defp enabled(config, available) do
    case Keyword.get(config, :enabled_backends) do
      nil -> available
      list -> Enum.filter(list, &(&1 in available))
    end
    |> Enum.sort()
  end

  defp config, do: Application.get_env(:fio, Fio.Agents, [])

  defp available(config),
    do: config |> Keyword.get(:backends, %{}) |> GenAgentServer.Backends.registry() |> Map.keys()

  @doc "Where the agent state file and the job log live."
  @spec paths() :: %{
          state: String.t(),
          jobs: String.t(),
          tasks: String.t(),
          work: String.t()
        }
  def paths do
    dir = Path.join(Fio.Node.data_dir(), "agents")

    %{
      state: Path.join(dir, "agents.json"),
      jobs: Path.join(dir, "jobs.jsonl"),
      tasks: Path.join(dir, "tasks.db"),
      work: Path.join(dir, "work")
    }
  end

  @doc """
  An agent started without a working directory runs in `work`, not in the
  directory the node was started from (often fio's own checkout). A base
  layer that names one keeps it.
  """
  @spec with_work_dir(map(), String.t()) :: map()
  def with_work_dir(base, work) do
    options = base["options"] || %{}

    if options["working_dir"],
      do: base,
      else: Map.put(base, "options", Map.put(options, "working_dir", work))
  end

  @doc false
  @spec child_spec(keyword()) :: Supervisor.child_spec()
  def child_spec(_opts) do
    paths = paths()
    File.mkdir_p!(Path.dirname(paths.state))
    File.chmod!(Path.dirname(paths.state), 0o700)
    File.mkdir_p!(paths.work)

    check_principals!()
    config = config()
    available = available(config)

    seeds = seeds(config, available)
    seeds = Keyword.update!(seeds, :base, &with_work_dir(&1, paths.work))

    opts =
      config
      |> Keyword.take(@passthrough)
      |> Keyword.merge(seeds)
      |> Keyword.merge(
        name: @server,
        store: {GenAgentServer.Store.File, path: paths.state},
        job_store: {GenAgentServer.JobStore.File, path: paths.jobs},
        # Task records (the Tasks facility); without a store the task API
        # returns :tasks_disabled.
        task_store: {GenAgentServer.TaskStore.SQLite, path: paths.tasks},
        # The tool a task's first prompt tells its worker to report with:
        # fio's, which passes the report key through to task_update/2.
        task_report_tool: "tasks_update",
        scrub_env: @scrub_env ++ Keyword.get(config, :scrub_env, [])
      )

    GenAgentServer.child_spec(opts)
  end

  # A scoped principal whose scope gen_agent_server would refuse stops the
  # node at boot, instead of quietly reaching nothing.
  defp check_principals! do
    for name <- Map.keys(Tokens.principals()) do
      case Scope.new(name, Tokens.scope(name)) do
        {:ok, _} -> :ok
        {:error, reason} -> raise ArgumentError, "principal #{name}: #{reason}"
      end
    end

    :ok
  end
end
