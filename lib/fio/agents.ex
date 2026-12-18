defmodule Fio.Agents do
  @moduledoc """
  The Agents facility: run Claude and Codex sessions. See "Agents" in
  `docs/fio2/design.md`.

  fio embeds gen_agent_server (`Fio.Agents.Runtime` starts it, with whichever
  gen_agent backends the node has) and exposes its
  operations as `agents_*` tools, keeping gen_agent_server's names. Every
  function here calls the `GenAgentServer` facade only.

  Records are gen_agent_server's: Persona, Agent and Job, returned as it
  returns them.

  ## Access

  fio's three levels map onto gen_agent_server's two roles:

  | fio | gen_agent_server | Note |
  |---|---|---|
  | admin | admin | Everything |
  | scoped | runner | Until scoped runner access lands upstream (package C), every scoped caller is the same runner principal and sees all runner-created work |
  | runner | none | No agents tools yet: a task reports on itself through Tasks in stage two |

  For scoped callers fio applies gen_agent_server's runner projection of jobs
  (metadata only for jobs an admin created, server-defined error codes, never
  backend text), which upstream lives in its MCP layer rather than its facade.
  """

  use Fio.Facility,
    name: "agents",
    description: "Run agent sessions: personas, named agents, jobs, one-off runs, usage.",
    errors: [:not_found]

  alias Fio.Agents.Runtime

  @statuses ~w(queued running completed failed cancelled interrupted lost)
  # What a scoped caller sees of a job an admin created.
  @runner_visible ~w(id label agent status submitted_at started_at finished_at usage cost_usd)

  @read [:admin, :scoped]
  @read_only %{"readOnlyHint" => true}

  @persona_name %{"type" => "string", "description" => "Persona name."}
  @agent_name %{"type" => "string", "description" => "Agent name."}
  @job_id %{"type" => "string", "description" => "Job id, from submit, run or job_list."}
  @view %{
    "type" => "string",
    "enum" => ["full", "summary"],
    "description" => "summary: id, status, timestamps and progress counters only. Default full."
  }
  @object %{"type" => "object"}

  # ------------------------------------------------------------ personas

  tool(:persona_list,
    description:
      "Saved personas: reusable agent definitions (a backend, such as claude or codex, plus its options). " <>
        "Each entry is {name, extends, backend, description}.",
    access: @read,
    annotations: @read_only,
    output: %{
      "type" => "object",
      "properties" => %{
        "personas" => %{
          "type" => "array",
          "items" => %{
            "type" => "object",
            "properties" => %{
              "name" => %{"type" => "string"},
              "extends" => %{"type" => ["string", "null"]},
              "backend" => %{"type" => ["string", "null"]},
              "description" => %{"type" => ["string", "null"]}
            },
            "required" => ["name", "extends", "backend", "description"]
          }
        }
      },
      "required" => ["personas"]
    }
  )

  @doc "Saved personas, sorted by name."
  @spec persona_list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def persona_list(_args, caller) do
    personas =
      for {name, p} <- Enum.sort(GenAgentServer.list_personas(read_opts(caller))) do
        %{
          "name" => name,
          "extends" => p["extends"],
          "backend" => p["backend"],
          "description" => p["description"]
        }
      end

    {:ok, %{"personas" => personas}}
  end

  tool(:persona_get,
    description:
      "A persona's full definition: backend, description, extends and options. " <>
        "Option values that can carry credentials read as \"[redacted]\".",
    access: @read,
    annotations: @read_only,
    input: %{
      "type" => "object",
      "properties" => %{"persona" => @persona_name},
      "required" => ["persona"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"name" => %{"type" => "string"}, "persona" => @object},
      "required" => ["name", "persona"]
    }
  )

  @doc "One persona by name."
  @spec persona_get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def persona_get(%{"persona" => name}, caller) do
    case GenAgentServer.get_persona(name, read_opts(caller)) do
      {:ok, persona} -> {:ok, %{"name" => name, "persona" => persona}}
      error -> error(error, caller)
    end
  end

  # -------------------------------------------------------------- agents

  tool(:agent_list,
    description:
      "Named and one-off agents: persona, backend, status, queue and turns. " <>
        "Scoped callers see only agents open to runner access.",
    access: @read,
    annotations: @read_only,
    output: %{
      "type" => "object",
      "properties" => %{"agents" => %{"type" => "array", "items" => @object}},
      "required" => ["agents"]
    }
  )

  @doc "Every agent the caller can reach."
  @spec agent_list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_list(_args, caller),
    do: {:ok, %{"agents" => GenAgentServer.list_agents(read_opts(caller))}}

  tool(:agent_get,
    description:
      "One agent: persona, overrides, effective options, status, session id and whether " <>
        "its working directory exists.",
    access: @read,
    annotations: @read_only,
    input: %{
      "type" => "object",
      "properties" => %{"agent" => @agent_name},
      "required" => ["agent"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"agent" => @object},
      "required" => ["agent"]
    }
  )

  @doc "One agent by name."
  @spec agent_get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_get(%{"agent" => name}, caller) do
    case GenAgentServer.get_agent(name, read_opts(caller)) do
      {:ok, agent} -> {:ok, %{"agent" => agent}}
      error -> error(error, caller)
    end
  end

  # ---------------------------------------------------------------- jobs

  tool(:job_get,
    description:
      "One job: status (queued, running, completed, failed, cancelled, interrupted, lost), " <>
        "progress, result and error. Reading never consumes the result. A lost job was " <>
        "unsettled when the node restarted and may have changed files: inspect before resubmitting.",
    access: @read,
    annotations: @read_only,
    input: %{
      "type" => "object",
      "properties" => %{"job_id" => @job_id, "view" => @view},
      "required" => ["job_id"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"job" => @object},
      "required" => ["job"]
    }
  )

  @doc "One job by id."
  @spec job_get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_get(%{"job_id" => id} = args, caller), do: read_job(id, 0, args, caller)

  tool(:job_wait,
    description:
      "Wait up to wait_seconds (default 60, at most 600) for a job to finish, then return it " <>
        "either way, in the shape of job_get.",
    access: @read,
    annotations: @read_only,
    input: %{
      "type" => "object",
      "properties" => %{
        "job_id" => @job_id,
        "wait_seconds" => %{"type" => "integer", "minimum" => 0, "maximum" => 600},
        "view" => @view
      },
      "required" => ["job_id"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"job" => @object},
      "required" => ["job"]
    }
  )

  @doc "Waits for a job to finish, or for the timeout, and returns it."
  @spec job_wait(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_wait(%{"job_id" => id} = args, caller),
    do: read_job(id, int(args, "wait_seconds", 60), args, caller)

  tool(:job_list,
    description: "Recent jobs, newest first, as brief entries. Filter by agent and status.",
    access: @read,
    annotations: @read_only,
    input: %{
      "agent" => @agent_name,
      "status" => %{"type" => "string", "enum" => @statuses},
      "limit" => %{
        "type" => "integer",
        "minimum" => 1,
        "maximum" => 200,
        "description" => "Default 20."
      },
      "view" => @view
    },
    output: %{
      "type" => "object",
      "properties" => %{"jobs" => %{"type" => "array", "items" => @object}},
      "required" => ["jobs"]
    }
  )

  @doc "Recent jobs the caller can see."
  @spec job_list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_list(args, caller) do
    role = role(caller)
    limit = int(args, "limit", 20)
    # A scoped caller's list is filtered after the read, so read the most.
    read_limit = if role == :runner, do: 200, else: limit

    opts = [
      agent: args["agent"],
      status: args["status"],
      limit: read_limit,
      server: Runtime.server()
    ]

    jobs =
      case Map.get(args, "view", "full") do
        "summary" ->
          opts |> GenAgentServer.list_job_summaries(role) |> visible(role) |> Enum.take(limit)

        "full" ->
          opts
          |> Keyword.put(:actor, role)
          |> GenAgentServer.list_jobs()
          |> visible(role)
          |> Enum.take(limit)
          |> Enum.map(&list_entry(&1, role))
      end

    {:ok, %{"jobs" => jobs}}
  end

  tool(:monitor,
    description:
      "Queue depth, running and queued counts, the oldest active jobs (default 10, at most 50) " <>
        "and retained outcomes, in the caller's scope. Admins also see backend capacity, " <>
        "why a job is queued and job log health.",
    access: @read,
    annotations: @read_only,
    input: %{"limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 50}},
    output: @object
  )

  @doc "A bounded snapshot of live work."
  @spec monitor(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def monitor(args, caller) do
    opts = Keyword.put(read_opts(caller), :limit, int(args, "limit", 10))

    case GenAgentServer.monitor(opts) do
      snapshot when is_map(snapshot) -> {:ok, snapshot}
      {:error, :invalid_limit} -> {:error, :invalid_input, "limit must be from 1 to 50"}
    end
  end

  tool(:usage,
    description:
      "Token and cost totals for settled jobs since the node started, by agent, persona and " <>
        "backend. Filters apply to every breakdown. Admin only until scoped access can limit " <>
        "the totals to the caller's own agents.",
    access: [:admin],
    annotations: @read_only,
    input: %{
      "agent" => @agent_name,
      "persona" => @persona_name,
      "backend" => %{"type" => "string"}
    },
    output: @object
  )

  @doc "Usage totals."
  @spec usage(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def usage(args, caller) do
    {:ok,
     GenAgentServer.usage(
       actor: role(caller),
       agent: args["agent"],
       persona: args["persona"],
       backend: args["backend"],
       server: Runtime.server()
     )}
  end

  # ------------------------------------------------------------- helpers

  defp role(%{"access" => "admin"}), do: :admin
  defp role(_caller), do: :runner

  defp read_opts(caller), do: [server: Runtime.server(), role: role(caller)]

  defp read_job(id, seconds, args, caller) do
    role = role(caller)
    view = if Map.get(args, "view") == "summary", do: :summary, else: :full
    opts = [server: Runtime.server()]

    result =
      cond do
        not visible?(id, role) -> {:error, {:unknown_job, id}}
        seconds > 0 -> GenAgentServer.await(id, seconds * 1000, opts)
        true -> GenAgentServer.get_job(id, opts)
      end

    # Access can be revoked while waiting.
    result = if visible?(id, role), do: result, else: {:error, {:unknown_job, id}}

    case result do
      {:ok, job} -> {:ok, %{"job" => job |> project(role) |> GenAgentServer.JobView.apply(view)}}
      error -> error(error, caller)
    end
  catch
    # The job scheduler restarted while we waited.
    :exit, _ -> {:error, :unavailable, "the job scheduler is restarting; try again"}
  end

  # Which jobs a scoped caller may see. gen_agent_server hides only the jobs
  # of task agents from runners, so fio adds: the job ran on an agent the
  # caller can reach now, or it was a one-off run a runner started.
  defp visible?(_id, :admin), do: true

  defp visible?(id, :runner) do
    case GenAgentServer.get_job(id, server: Runtime.server()) do
      {:ok, job} -> visible([job], :runner) != []
      _ -> false
    end
  end

  defp visible(jobs, :admin), do: jobs

  defp visible(jobs, :runner) do
    opts = [server: Runtime.server()]

    reachable =
      MapSet.new(
        GenAgentServer.list_agents(server: Runtime.server(), role: :runner),
        & &1["name"]
      )

    Enum.filter(jobs, fn %{"id" => id} = job ->
      full = full_job(job, opts)

      not GenAgentServer.job_hidden_from_runners?(id, opts) and
        (MapSet.member?(reachable, full["agent"]) or
           (full["ephemeral"] == true and GenAgentServer.job_created_by(id, opts) == :runner))
    end)
  end

  # Summary entries carry no agent; read the full job for them.
  defp full_job(%{"agent" => _} = job, _opts), do: job

  defp full_job(%{"id" => id}, opts) do
    case GenAgentServer.get_job(id, opts) do
      {:ok, job} -> job
      _ -> %{}
    end
  end

  # Integer arguments: JSON allows 1.0 for an integer, and the schema check
  # accepts it.
  defp int(args, key, default) do
    case Map.get(args, key, default) do
      n when is_float(n) -> trunc(n)
      n -> n
    end
  end

  # Ported from GenAgentServer.MCP.Helpers.project_job/2.
  defp project(job, :admin), do: job

  defp project(job, :runner) do
    opts = [server: Runtime.server()]

    if GenAgentServer.job_created_by(job["id"], opts) == :runner do
      code = GenAgentServer.job_error_code(job["id"], opts)
      %{job | "error" => job["error"] && (code || "backend_error"), "error_info" => nil}
    else
      Map.take(job, @runner_visible)
    end
  end

  # Ported from GenAgentServer.MCP.Helpers.list_entry/2 and brief/1.
  defp list_entry(job, role) do
    if role == :runner and
         GenAgentServer.job_created_by(job["id"], server: Runtime.server()) != :runner do
      Map.take(job, @runner_visible)
    else
      job
      |> Map.take(~w(id agent status label prompt submitted_at finished_at progress))
      |> Map.update("progress", nil, &(&1 && Map.take(&1, ~w(events tool_calls last_activity))))
    end
  end

  # gen_agent_server errors as fio's error shape. Messages are written here
  # from the error's tag, never copied from a backend.
  defp error({:error, {:unknown_persona, name}}, _caller),
    do: {:error, :not_found, "no persona #{inspect(name)}"}

  defp error({:error, {:unknown_agent, name}}, _caller),
    do: {:error, :not_found, "no agent #{inspect(name)}"}

  defp error({:error, {:unknown_job, id}}, _caller),
    do: {:error, :not_found, "no job #{inspect(id)}; it may have expired"}

  defp error({:error, :invalid_view}, _caller),
    do: {:error, :invalid_input, ~s(view must be "full" or "summary")}
end
