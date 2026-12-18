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
    errors: [
      :not_found,
      :conflict,
      :invalid_options,
      :limit_reached,
      :not_delivered,
      :unavailable
    ]

  require Logger

  alias Fio.Agents.{Meta, Requests, Runtime}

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
      "Named and one-off agents: persona, backend, status, queue and turns, plus fio's kind " <>
        "(leader, owner, task, or null) and parent. Scoped callers see only agents open to " <>
        "runner access.",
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
    do: {:ok, %{"agents" => caller |> read_opts() |> GenAgentServer.list_agents() |> with_meta()}}

  tool(:agent_get,
    description:
      "One agent: persona, overrides, effective options, status, session id, whether " <>
        "its working directory exists, and fio's kind and parent.",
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
      {:ok, agent} -> {:ok, %{"agent" => agent |> List.wrap() |> with_meta() |> hd()}}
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

  # -------------------------------------------------------------- writes

  @admin [:admin]
  @options %{
    "type" => "object",
    "description" =>
      "The backend's own options (see options_reference in gen_agent_server); null unsets."
  }
  @idempotency_key %{
    "type" => "string",
    "description" =>
      "Repeating the call with the same key and arguments returns the first result."
  }
  @wait %{"type" => "integer", "minimum" => 0, "maximum" => 600}
  @kind %{"type" => "string", "enum" => ["leader", "owner", "task"]}
  @parent %{
    "type" => "string",
    "description" => "Who started it: an agent name, or a label such as leader."
  }
  @job_payload %{
    "type" => "object",
    "properties" => %{"job" => @object},
    "required" => ["job"]
  }
  @warning %{"type" => "string", "description" => "Set when the change is not saved to disk."}

  tool(:persona_put,
    description:
      "Create or replace a persona. The backend validates the options before anything is " <>
        "saved. Running agents pick up a change with agent_update.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "persona" => %{
          "type" => "string",
          "description" => "Name: lower case letters, digits, - and _."
        },
        "description" => %{"type" => "string"},
        "backend" => %{"type" => "string", "description" => "claude or codex."},
        "extends" => %{"type" => "string", "description" => "A persona to inherit from."},
        "options" => @options
      },
      "required" => ["persona", "options"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"persona" => @object, "warning" => @warning}
    }
  )

  @doc "Creates or replaces a persona."
  @spec persona_put(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def persona_put(%{"persona" => name} = args, caller) do
    attrs = Map.take(args, ~w(description backend options extends))

    reply(
      GenAgentServer.put_persona(name, attrs, server: Runtime.server()),
      caller,
      &%{"persona" => &1}
    )
  end

  tool(:persona_delete,
    description: "Delete a persona that no agent uses and no persona extends.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{"persona" => @persona_name},
      "required" => ["persona"]
    },
    output: %{"type" => "object", "properties" => %{"warning" => @warning}}
  )

  @doc "Deletes a persona."
  @spec persona_delete(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def persona_delete(%{"persona" => name}, caller),
    do: reply(GenAgentServer.delete_persona(name, server: Runtime.server()), caller)

  tool(:agent_start,
    description:
      "Create a named agent from a persona and option overrides. It keeps its conversation " <>
        "across calls and node restarts. kind defaults to owner.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "agent" => %{"type" => "string", "description" => "New agent name."},
        "persona" => @persona_name,
        "backend" => %{"type" => "string", "description" => "Override the persona's backend."},
        "options" => @options,
        "runner_access" => %{
          "type" => "boolean",
          "description" =>
            "Let scoped callers submit to it (default false). It then shares its conversation " <>
              "with every scoped caller and admin who submits to it."
        },
        "kind" => @kind,
        "parent" => @parent,
        "idempotency_key" => @idempotency_key
      },
      "required" => ["agent"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "agent" => %{"type" => "string"},
        "kind" => @kind,
        "parent" => %{"type" => ["string", "null"]},
        "warning" => @warning
      },
      "required" => ["agent", "kind", "parent"]
    }
  )

  @doc "Starts a named agent and records its kind and parent."
  @spec agent_start(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_start(%{"agent" => name} = args, caller) do
    Requests.once(args["idempotency_key"], "agent_start", args, fn ->
      kind = Map.get(args, "kind", "owner")
      parent = args["parent"]

      opts =
        [
          persona: args["persona"],
          backend: args["backend"],
          options: args["options"] || %{},
          server: Runtime.server()
        ] ++
          if(Map.has_key?(args, "runner_access"),
            do: [runner_access: args["runner_access"]],
            else: []
          )

      reply(GenAgentServer.start_agent(name, opts), caller, fn agent ->
        :ok = Meta.put!(agent, kind, parent)
        %{"agent" => agent, "kind" => kind, "parent" => parent}
      end)
    end)
  end

  tool(:agent_update,
    description:
      "Change an agent's persona, backend or options and restart it. It keeps its " <>
        "conversation unless reset_session is set or the backend changes. kind and parent " <>
        "update fio's record only.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "agent" => @agent_name,
        "persona" => @persona_name,
        "backend" => %{"type" => "string"},
        "options" => @options,
        "replace_options" => %{
          "type" => "boolean",
          "description" => "Replace all overrides instead of merging."
        },
        "runner_access" => %{"type" => "boolean"},
        "reset_session" => %{"type" => "boolean", "description" => "Start a fresh conversation."},
        "force" => %{"type" => "boolean", "description" => "Interrupt a running turn."},
        "kind" => @kind,
        "parent" => @parent
      },
      "required" => ["agent"]
    },
    output: %{"type" => "object", "properties" => %{"agent" => @object, "warning" => @warning}}
  )

  @doc "Updates an agent."
  @spec agent_update(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_update(%{"agent" => name} = args, caller) do
    changes = Map.drop(args, ~w(agent kind parent))
    server = [server: Runtime.server()]

    result =
      if changes == %{} and (Map.has_key?(args, "kind") or Map.has_key?(args, "parent")),
        do: GenAgentServer.get_agent(name, server),
        else: GenAgentServer.update_agent(name, changes, server)

    reply(result, caller, fn agent ->
      if Map.has_key?(args, "kind") or Map.has_key?(args, "parent") do
        current = Meta.for_agents([name])[name] || %{"kind" => "owner", "parent" => nil}

        :ok =
          Meta.put!(
            name,
            Map.get(args, "kind", current["kind"]),
            Map.get(args, "parent", current["parent"])
          )
      end

      %{"agent" => agent}
    end)
  end

  tool(:agent_stop,
    description: "Stop and delete an agent, including one whose saved definition is invalid.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{"agent" => @agent_name},
      "required" => ["agent"]
    },
    output: %{"type" => "object", "properties" => %{"warning" => @warning}}
  )

  @doc "Stops and deletes an agent."
  @spec agent_stop(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_stop(%{"agent" => name}, caller) do
    result = GenAgentServer.stop_agent(name, server: Runtime.server())
    if ok?(result), do: Meta.delete(name)
    reply(result, caller)
  end

  tool(:agent_notify,
    description:
      "Push an external event into an agent; it reacts with a turn of its own, which shows " <>
        "in job_list. Returns once the event is handed to the agent.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{"agent" => @agent_name, "event" => %{"type" => "string"}},
      "required" => ["agent", "event"]
    },
    output: @object
  )

  @doc "Notifies an agent of an event."
  @spec agent_notify(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_notify(%{"agent" => name, "event" => event}, caller) do
    result = GenAgentServer.notify(name, event, actor: role(caller), server: Runtime.server())
    reply(result, caller)
  end

  tool(:agent_message,
    description:
      "Experimental. Send information to a running agent without starting a turn, framed as " <>
        "a message from another agent, not from the user. The route says how it went: live " <>
        "(joined the running turn), context (reaches the next turn) or hook (at its next tool " <>
        "call). It is not an instruction; use submit for that.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "agent" => @agent_name,
        "text" => %{"type" => "string", "description" => "At most 4096 bytes."},
        "from" => %{"type" => "string", "description" => "Sender label shown to the model."}
      },
      "required" => ["agent", "text"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"agent" => %{"type" => "string"}, "route" => %{"type" => "string"}},
      "required" => ["agent", "route"]
    }
  )

  @doc "Sends a message to a running agent."
  @spec agent_message(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def agent_message(%{"agent" => name, "text" => text} = args, caller) do
    result =
      GenAgentServer.message(name, text,
        from: args["from"],
        actor: role(caller),
        server: Runtime.server()
      )

    reply(result, caller, &Map.put(&1, "agent", name))
  end

  tool(:submit,
    description:
      "Send a prompt to a named agent. Waits up to wait_seconds (default 0, at most 600) and " <>
        "returns the job, finished or not; follow it with job_wait.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "agent" => @agent_name,
        "prompt" => %{"type" => "string"},
        "wait_seconds" => @wait,
        "label" => %{"type" => "string", "description" => "Short label to find the job later."},
        "idempotency_key" => @idempotency_key
      },
      "required" => ["agent", "prompt"]
    },
    output: @job_payload
  )

  @doc "Submits a prompt to a named agent."
  @spec submit(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def submit(%{"agent" => name, "prompt" => prompt} = args, caller) do
    Requests.once(args["idempotency_key"], "submit", args, fn ->
      opts = [label: args["label"], actor: role(caller), server: Runtime.server()]

      case GenAgentServer.submit(name, prompt, opts) do
        {:ok, id} -> read_job(id, int(args, "wait_seconds", 0), %{}, caller)
        error -> error(error, caller)
      end
    end)
  end

  tool(:run,
    description:
      "Run a one-off task: a throwaway agent from a persona gets the prompt and is disposed " <>
        "of when it finishes. Waits up to wait_seconds (default 120, at most 600), then " <>
        "returns the job; follow it with job_wait. The agent is recorded as kind task. Scoped " <>
        "callers must name a persona and may not override sensitive options.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "prompt" => %{
          "type" => "string",
          "description" => "The complete task. The agent has no other context."
        },
        "persona" => @persona_name,
        "backend" => %{"type" => "string"},
        "options" => @options,
        "wait_seconds" => @wait,
        "label" => %{"type" => "string"},
        "parent" => @parent,
        "idempotency_key" => @idempotency_key
      },
      "required" => ["prompt"]
    },
    output: @job_payload
  )

  @doc "Runs a one-off task."
  @spec run(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def run(%{"prompt" => prompt} = args, caller) do
    Requests.once(args["idempotency_key"], "run", args, fn ->
      opts = [
        persona: args["persona"],
        backend: args["backend"],
        options: args["options"] || %{},
        label: args["label"],
        actor: role(caller),
        server: Runtime.server()
      ]

      case GenAgentServer.run(prompt, opts) do
        {:ok, id} ->
          record_task_agent(id, args["parent"])
          read_job(id, int(args, "wait_seconds", 120), %{}, caller)

        error ->
          error(error, caller)
      end
    end)
  end

  tool(:job_cancel,
    description: "Cancel a queued job or interrupt a running one.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{"job_id" => @job_id},
      "required" => ["job_id"]
    },
    output: @job_payload
  )

  @doc "Cancels a job."
  @spec job_cancel(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_cancel(%{"job_id" => id}, caller) do
    result = GenAgentServer.cancel(id, actor: role(caller), server: Runtime.server())
    reply(result, caller, &%{"job" => project(&1, role(caller))})
  end

  tool(:job_changes,
    description:
      "Follow jobs without rescanning: without a cursor, a snapshot of active jobs and a " <>
        "cursor; with one, the changes after it ({id, status}), has_more and the next cursor. " <>
        "resync_required comes with a fresh snapshot when the reader fell behind.",
    access: @admin,
    annotations: @read_only,
    input: %{
      "cursor" => %{"type" => "string"},
      "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 50}
    },
    output: @object
  )

  @doc "A snapshot and cursor, or the job changes after a cursor."
  @spec job_changes(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_changes(args, caller) do
    opts =
      for(
        {key, value} <- Map.take(args, ["cursor", "limit"]),
        do: {String.to_existing_atom(key), value}
      ) ++
        [server: Runtime.server()]

    case GenAgentServer.job_changes(opts) do
      result when is_map(result) -> {:ok, result}
      {:error, :invalid_cursor} -> {:error, :invalid_input, "invalid job changes cursor"}
      error -> error(error, caller)
    end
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

  defp ok?(:ok), do: true
  defp ok?({:ok, _}), do: true
  defp ok?({:ok, _, _}), do: true
  defp ok?(_), do: false

  # A gen_agent_server result as fio's: `shape` builds the payload from the
  # value; a save that failed after the change took effect adds `warning`.
  defp reply(result, caller, shape \\ fn _ -> %{} end)
  defp reply(:ok, _caller, _shape), do: {:ok, %{}}
  defp reply({:ok, value}, _caller, shape), do: {:ok, shape.(value)}

  defp reply({:ok, value, [persisted: false, warning: warning]}, caller, shape) do
    {:ok, payload} = reply(if(value == :ok, do: :ok, else: {:ok, value}), caller, shape)
    {:ok, Map.put(payload, "warning", warning)}
  end

  defp reply(error, caller, _shape), do: error(error, caller)

  defp with_meta(agents) do
    meta = agents |> Enum.map(& &1["name"]) |> Enum.filter(&is_binary/1) |> Meta.for_agents()
    Enum.map(agents, &Map.merge(&1, meta[&1["name"]] || %{"kind" => nil, "parent" => nil}))
  end

  # The throwaway agent of a run is a task. A failed write is logged: the run
  # has started and must not be reported as failed.
  defp record_task_agent(job_id, parent) do
    case GenAgentServer.get_job(job_id, server: Runtime.server()) do
      {:ok, %{"agent" => agent}} when is_binary(agent) -> Meta.put!(agent, "task", parent)
      _ -> :ok
    end
  rescue
    e -> Logger.error("agents: could not record task agent of #{job_id}: #{Exception.message(e)}")
  end

  # ------------------------------------------------------------- errors

  # gen_agent_server errors as fio's error shape. Messages are written here
  # from the error's tag and the names the server put in it, never copied
  # from a backend. Admins get the reason itself for anything not listed.
  @not_found ~w(unknown_persona unknown_agent unknown_job unknown_backend unknown_task)a
  @conflict ~w(already_exists persona_in_use persona_cycle invalid_descendant)a
  @invalid_options ~w(invalid_option unknown_option reserved_option redacted_option_without_value
                      runner_forbidden_options runner_options_without_schema invalid_options
                      backend_error invalid_name invalid_extends persona_chain_too_deep)a
  @limit ~w(max_agents max_ephemeral queue_full inbox_full)a
  @not_delivered ~w(delivery_failed hooks_not_enabled message_agent_not_running)a

  defp error({:error, {:admin_only, tool}}, _caller),
    do: {:error, :forbidden, "#{tool} needs admin access"}

  defp error({:error, {tag, name} = reason}, caller) when tag in @not_found,
    do:
      {:error, :not_found,
       "#{noun(tag)} #{inspect(name)} not found" <> detail(reason, caller, false)}

  defp error({:error, {tag, _} = reason}, caller) when tag in @conflict,
    do: {:error, :conflict, "#{tag}" <> detail(reason, caller)}

  defp error({:error, reason}, caller)
       when is_tuple(reason) and tuple_size(reason) > 0 and elem(reason, 0) in @invalid_options,
       do: {:error, :invalid_options, "#{elem(reason, 0)}" <> detail(reason, caller)}

  defp error({:error, reason}, caller)
       when is_tuple(reason) and tuple_size(reason) > 0 and elem(reason, 0) in @limit,
       do: {:error, :limit_reached, "#{elem(reason, 0)}" <> detail(reason, caller)}

  defp error({:error, reason}, caller)
       when is_tuple(reason) and tuple_size(reason) > 0 and elem(reason, 0) in @not_delivered,
       do: {:error, :not_delivered, "#{elem(reason, 0)}" <> detail(reason, caller)}

  defp error({:error, :not_alive}, _caller),
    do: {:error, :not_delivered, "the agent is not running"}

  defp error({:error, {:message_too_large, _}}, _caller),
    do: {:error, :invalid_input, "text is longer than 4096 bytes"}

  defp error({:error, :runner_persona_required}, _caller),
    do: {:error, :invalid_options, "scoped callers must name a persona"}

  defp error({:error, :runner_backend_override}, _caller),
    do: {:error, :invalid_options, "scoped callers may not override the backend"}

  defp error({:error, :invalid_view}, _caller),
    do: {:error, :invalid_input, ~s(view must be "full" or "summary")}

  defp error({:error, :invalid_limit}, _caller),
    do: {:error, :invalid_input, "limit is out of range"}

  defp error({:error, reason}, caller)
       when reason in [:manager_unavailable, :server_unavailable] or
              (is_tuple(reason) and elem(reason, 0) == :backend_start_failed),
       do: {:error, :unavailable, "the agent could not be started" <> detail(reason, caller)}

  defp error({:error, %GenAgent.Backend.Error{} = e}, caller),
    do: {:error, :unavailable, "backend error #{e.kind}" <> detail(e.message, caller)}

  defp error({:error, reason}, caller),
    do: {:error, :internal, "request failed" <> detail(reason, caller)}

  # Admins see the server's reason; scoped callers never see more than the code.
  defp detail(reason, caller, always? \\ true)
  defp detail(_reason, _caller, false), do: ""

  defp detail(reason, %{"access" => "admin"}, true),
    do: ": " <> inspect(reason, limit: 20, printable_limit: 500)

  defp detail(_reason, _caller, true), do: ""

  defp noun(tag), do: tag |> Atom.to_string() |> String.replace_prefix("unknown_", "")
end
