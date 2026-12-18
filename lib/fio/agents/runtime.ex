defmodule Fio.Agents.Runtime do
  @moduledoc false
  # Starts the embedded gen_agent_server instance under fio's tree, with its
  # agent state and job log in the node's data directory. Configuration is
  # `config :fio, Fio.Agents` (see config/config.exs).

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

    opts =
      config
      |> Keyword.take(@passthrough)
      |> Keyword.merge(
        name: @server,
        store: {GenAgentServer.Store.File, path: paths.state},
        job_store: {GenAgentServer.JobStore.File, path: paths.jobs},
        scrub_env: @scrub_env ++ Keyword.get(config, :scrub_env, [])
      )

    GenAgentServer.child_spec(opts)
  end
end
