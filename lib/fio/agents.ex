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
  | scoped | runner | gen_agent_server now has scoped principals (package C); until fio moves to them, every scoped caller is the same runner principal and sees all runner-created work |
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

  alias Fio.Agents.{Connection, Meta, Requests, Runtime}
  alias Fio.Handovers.Handover
  alias Fio.MCP.Tokens
  alias GenAgentServer.{RunnerView, Scope}

  @statuses ~w(queued running completed failed cancelled interrupted lost)
  @active ~w(queued running)
  @terminal ~w(completed failed cancelled interrupted lost)

  @read [:admin, :scoped]
  # fio's labels on agents.
  @kind_label "fio.kind"
  @owner_label "fio.owner"
  @no_meta %{"kind" => nil, "parent" => nil}
  @parent_label "fio.parent"
  @done %{"type" => "boolean", "description" => "True once the job is settled."}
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

  @doc "The names of the agent backends this node can run, sorted."
  @spec backends() :: [String.t()]
  def backends, do: Runtime.enabled_backends()

  # ------------------------------------------------------------ personas

  tool(:persona_list,
    description:
      "Saved personas: reusable agent definitions (a backend plus its options). " <>
        "Each entry is {name, extends, backend, available, description}; backend is the one " <>
        "the persona resolves to, and available says whether this node can run it.",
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
              "backend" => %{"type" => "string"},
              "available" => %{"type" => "boolean"},
              "description" => %{"type" => ["string", "null"]}
            },
            "required" => ["name", "extends", "backend", "available", "description"]
          }
        }
      },
      "required" => ["personas"]
    }
  )

  @doc "Saved personas, sorted by name."
  @spec persona_list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def persona_list(_args, caller) do
    all = GenAgentServer.list_personas(read_opts(caller))
    base = Runtime.base_backend()
    enabled = Runtime.enabled_backends()

    personas =
      for {name, p} <- Enum.sort(all) do
        backend = persona_backend(all, name, base)

        %{
          "name" => name,
          "extends" => p["extends"],
          "backend" => backend,
          "available" => backend in enabled,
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

  @doc """
  The backend a persona resolves to now, or `{:error, :not_found, message}`.
  """
  @spec persona_backend(String.t()) :: {:ok, String.t()} | Fio.Facility.result()
  def persona_backend(name) do
    all = GenAgentServer.list_personas(server: Runtime.server())

    if Map.has_key?(all, name),
      do: {:ok, persona_backend(all, name, Runtime.base_backend())},
      else: {:error, :not_found, "persona #{inspect(name)} not found"}
  end

  @doc """
  Options that connect an agent running `persona` to this node's MCP endpoint
  at `level` (see `Fio.Agents.Connection`), to pass as its `options`. A
  backend without a connection entry gets none: `{:ok, %{}}`.
  """
  @spec connection_options(String.t(), :scoped | :runner, String.t() | nil) ::
          Fio.Facility.result()
  def connection_options(persona, level, context_key \\ nil) do
    all = GenAgentServer.list_personas(server: Runtime.server())

    with {:ok, backend} <- persona_backend(persona) do
      own = persona_options(all, persona)

      case Connection.options(backend, own, level, context_key) do
        {:ok, options} -> checked_connection(options)
        {:error, :not_configured} -> {:ok, %{}}
      end
    end
  end

  # A list option the persona keeps secret reads back redacted: fio cannot
  # add to it without losing the persona's own values.
  defp checked_connection(options) do
    case Enum.find(options, fn {_k, v} -> is_list(v) and "[redacted]" in v end) do
      nil ->
        {:ok, options}

      {key, _} ->
        {:error, :invalid_options,
         "the persona sets a secret #{key}; fio cannot add its MCP connection to it"}
    end
  end

  # A persona's options with its ancestors' underneath, nearest last.
  defp persona_options(all, name, seen \\ []) do
    p = all[name] || %{}

    inherited =
      if p["extends"] && p["extends"] not in seen,
        do: persona_options(all, p["extends"], [name | seen]),
        else: %{}

    Map.merge(inherited, p["options"] || %{})
  end

  # The backend a persona resolves to: its own, else the nearest ancestor's,
  # else the base layer's.
  defp persona_backend(all, name, base, seen \\ []) do
    p = all[name] || %{}

    cond do
      p["backend"] ->
        p["backend"]

      p["extends"] && p["extends"] not in seen ->
        persona_backend(all, p["extends"], base, [name | seen])

      true ->
        base
    end
  end

  # ---------------------------------------------------------------- jobs

  tool(:job_get,
    description:
      "One job: status (queued, running, completed, failed, cancelled, interrupted, lost), " <>
        "progress, result and error, and done (true once the job is settled). Reading never " <>
        "consumes the result. A lost job was " <>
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
      "properties" => %{"job" => @object, "done" => @done, "message" => %{"type" => "string"}},
      "required" => ["job", "done"]
    }
  )

  @doc "One job by id."
  @spec job_get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_get(%{"job_id" => id} = args, caller), do: read_job(id, 0, args, caller)

  tool(:job_wait,
    description:
      "Wait up to wait_seconds (default 60, at most 600) for a job to finish, then return it " <>
        "either way, in the shape of job_get. A job still running at the timeout comes back " <>
        "with done false and a message saying so; call again to keep waiting.",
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
      "properties" => %{"job" => @object, "done" => @done, "message" => %{"type" => "string"}},
      "required" => ["job", "done"]
    }
  )

  @doc "Waits for a job to finish, or for the timeout, and returns it."
  @spec job_wait(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_wait(%{"job_id" => id} = args, caller),
    do: read_job(id, int(args, "wait_seconds", 60), args, caller)

  tool(:job_list,
    description:
      "Recent jobs, newest first, as brief entries. Filter by agent, status and parent. " <>
        "Each entry carries the kind and parent of its agent, so jobs group by who started them.",
    access: @read,
    annotations: @read_only,
    input: %{
      "agent" => @agent_name,
      "status" => %{"type" => "string", "enum" => @statuses},
      "parent" => %{
        "type" => "string",
        "description" => "Only jobs of agents started with this parent."
      },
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
    access = access(caller)
    limit = int(args, "limit", 20)
    # gen_agent_server filters by visibility before its limit; only the
    # parent filter runs after the read, so read the most for it.
    read_limit = if args["parent"], do: 200, else: limit

    opts =
      with_scope(
        [
          agent: args["agent"],
          status: args["status"],
          limit: read_limit,
          server: Runtime.server()
        ],
        caller
      )

    jobs =
      case Map.get(args, "view", "full") do
        "summary" ->
          GenAgentServer.list_job_summaries(opts, role)

        "full" ->
          opts
          |> Keyword.put(:actor, role)
          |> GenAgentServer.list_jobs()
      end
      |> with_job_meta(access)
      |> filter_parent(args["parent"])
      |> Enum.take(limit)
      |> Enum.map(&list_entry(&1, access, args))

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

    case if(opts[:scope], do: :scope_unsupported, else: GenAgentServer.monitor(opts)) do
      :scope_unsupported -> scope_unsupported("monitor")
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
      "The backend's own options, checked by the backend before anything is saved " <>
        "(agents_persona_get shows a persona's). In agent_update, null unsets one."
  }
  @idempotency_key %{
    "type" => "string",
    "description" =>
      "Repeating the call with the same key and arguments returns the first result."
  }
  @wait %{"type" => "integer", "minimum" => 0, "maximum" => 600}
  @kind %{"type" => "string", "enum" => ["leader", "owner", "task"]}
  @parent_job %{
    "type" => "string",
    "description" =>
      "The running job this one is delegated from. The job records parent_job, root_job " <>
        "and depth; the node's delegation limits apply."
  }
  @parent %{
    "type" => ["string", "null"],
    "description" =>
      "Who started it: an agent name, or a label such as leader. Null clears it on update."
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
    start = fn ->
      kind = Map.get(args, "kind", "owner")
      parent = args["parent"]

      opts =
        [
          persona: args["persona"],
          backend: args["backend"],
          options: args["options"] || %{},
          labels: kind |> labels(parent) |> owner_label(args),
          server: Runtime.server()
        ] ++
          if(Map.has_key?(args, "runner_access"),
            do: [runner_access: args["runner_access"]],
            else: []
          )

      reply(GenAgentServer.start_agent(name, opts), caller, fn agent ->
        # A row left by an earlier agent of this name would be read instead.
        :ok = Meta.delete(agent)
        %{"agent" => agent, "kind" => kind, "parent" => parent}
      end)
    end

    Requests.once(args["idempotency_key"], caller, "agent_start", args, start, &{:ok, &1})
  end

  tool(:agent_update,
    description:
      "Change an agent's persona, backend or options and restart it. It keeps its " <>
        "conversation unless reset_session is set or the backend changes. Changing only " <>
        "kind or parent does not restart it; a run agent's are fixed by agents_run.",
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
    meta? = Map.has_key?(args, "kind") or Map.has_key?(args, "parent")
    agent = read_agent(name)
    current = if agent, do: Map.take(agent, ~w(kind parent)), else: %{}

    cond do
      meta? and current["kind"] == nil and not Map.has_key?(args, "kind") ->
        {:error, :invalid_input, "agent #{inspect(name)} has no kind yet; set kind too"}

      # A run's job keeps the labels its agent had at the start, so changing
      # them later would make the agent and its job disagree.
      meta? and agent["ephemeral"] == true ->
        {:error, :invalid_input, "a run agent's kind and parent are set by agents_run"}

      true ->
        do_update(name, args, meta?, agent, caller)
    end
  end

  defp do_update(name, args, meta?, agent, caller) do
    # Only the fields this tool declares reach the server.
    changes =
      Map.take(
        args,
        ~w(persona backend options replace_options runner_access reset_session force)
      )

    changes = if meta?, do: Map.put(changes, "labels", label_changes(args, agent)), else: changes
    server = [server: Runtime.server()]
    result = GenAgentServer.update_agent(name, changes, server)

    reply(result, caller, fn _ ->
      # An older row goes once the labels are on disk.
      if meta? and persisted?(result), do: Meta.delete(name)
      {:ok, agent} = GenAgentServer.get_agent(name, server)
      %{"agent" => agent |> List.wrap() |> with_meta() |> hd()}
    end)
  end

  # Only the keys asked for, so concurrent updates of kind and of parent do
  # not undo each other. An agent known only from an older row gets its kind
  # carried over.
  defp label_changes(args, agent) do
    labels = (agent && agent["labels"]) || %{}

    %{}
    |> put_present(args, "kind", @kind_label)
    |> put_present(args, "parent", @parent_label)
    |> then(fn changes ->
      if labels[@kind_label] == nil and not Map.has_key?(changes, @kind_label),
        do: Map.put(changes, @kind_label, agent && agent["kind"]),
        else: changes
    end)
  end

  defp put_present(changes, args, key, label) do
    if Map.has_key?(args, key), do: Map.put(changes, label, args[key]), else: changes
  end

  defp persisted?({:ok, _, opts}) when is_list(opts), do: Keyword.get(opts, :persisted, true)
  defp persisted?(_result), do: true

  # The agent with fio's kind and parent, or nil.
  defp read_agent(name) do
    case GenAgentServer.get_agent(name, server: Runtime.server()) do
      {:ok, agent} -> agent |> List.wrap() |> with_meta() |> hd()
      _ -> nil
    end
  end

  tool(:rotate,
    description:
      "Rotate a named agent's session: record a handover note and reset its conversation; " <>
        "its next submitted prompt opens with the node's brief and the note. Refused while " <>
        "the agent is busy, and for an agent an owner holds (use owners_rotate).",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "agent" => @agent_name,
        "note" => %{
          "type" => "string",
          "minLength" => 1,
          "maxLength" => 20_000,
          "description" => "What is in flight, open questions, next steps."
        }
      },
      "required" => ["agent", "note"]
    },
    output: %{
      "type" => "object",
      "properties" => %{"agent" => @object, "handover" => @object},
      "required" => ["agent", "handover"]
    }
  )

  @doc "Rotates a named agent's session."
  @spec rotate(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def rotate(%{"agent" => name, "note" => note}, caller) do
    case read_agent(name) do
      nil ->
        {:error, :not_found, "agent #{inspect(name)} not found"}

      %{"ephemeral" => true} ->
        {:error, :invalid_input, "a run agent is disposed of when it finishes; nothing to rotate"}

      agent ->
        rotatable_agent(agent, name, note, caller)
    end
  end

  # Owners rotate through owners_rotate; a task's worker belongs to its task,
  # whose follow-ups (tasks_message) would never see a note.
  defp rotatable_agent(agent, name, note, caller) do
    cond do
      owner_of(agent) ->
        {:error, :conflict,
         "agent #{name} is held by owner #{owner_of(agent)}; use owners_rotate"}

      agent["kind"] == "task" ->
        {:error, :conflict, "agent #{name} is a #{agent["kind"]} agent; it is not rotated here"}

      true ->
        do_rotate(name, note, caller)
    end
  end

  defp do_rotate(name, note, caller) do
    case GenAgentServer.update_agent(name, %{"reset_session" => true}, server: Runtime.server()) do
      {:error, :busy} ->
        {:error, :conflict, "agent #{name} is busy with a turn; rotate it when the turn settles"}

      {:ok, _} = ok ->
        handover = Fio.Handovers.write("agent", name, nil, note, who(caller))
        :ok = Fio.Handovers.applied("agent", name)
        rotated(name, caller)

        reply(ok, caller, fn _ ->
          %{
            "agent" => read_agent(name),
            "handover" => Handover.to_data(Fio.Handovers.latest("agent", name) || handover)
          }
        end)

      error ->
        reply(error, caller)
    end
  end

  defp rotated(name, caller) do
    Fio.Activity.append(%{
      "facility" => "agents",
      "kind" => "agent_rotated",
      "subject" => name,
      "summary" => String.slice("#{who(caller)} rotated agent #{name}'s session", 0, 500)
    })
  end

  defp who(%{"principal" => p}) when is_binary(p) and p != "", do: p
  defp who(%{"access" => access}), do: access
  defp who(_caller), do: "unknown"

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
    opts = with_scope([actor: role(caller), server: Runtime.server()], caller)
    result = GenAgentServer.notify(name, event, opts)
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
    if scope(caller),
      do: scope_unsupported("agent_message"),
      else: message(name, text, args, caller)
  end

  defp message(name, text, args, caller) do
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
        "parent_job" => @parent_job,
        "idempotency_key" => @idempotency_key
      },
      "required" => ["agent", "prompt"]
    },
    output: @job_payload
  )

  @doc "Submits a prompt to a named agent."
  @spec submit(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def submit(args, caller) do
    if parent_job_allowed?(args, caller),
      do: do_submit(args, caller),
      else: {:error, :invalid_input, "parent_job is not a running job here (unknown)"}
  end

  defp do_submit(%{"agent" => name, "prompt" => prompt} = args, caller) do
    start = fn ->
      opts =
        [label: args["label"], actor: role(caller), server: Runtime.server()]
        |> put_parent_job(args)
        |> with_scope(caller)

      # The first prompt after agents_rotate opens with the brief and the note.
      handover = Fio.Handovers.to_carry("agent", name)
      prompt = if handover, do: rotated_opening(handover, prompt), else: prompt
      result = outcome(fn -> GenAgentServer.submit(name, prompt, opts) end)

      with {:ok, job_id} when not is_nil(handover) <- result,
           do: Fio.Handovers.carried(handover, job_id)

      started(result, caller)
    end

    Requests.once(
      args["idempotency_key"],
      caller,
      "submit",
      args,
      start,
      &started(&1, args, 0, caller)
    )
  end

  defp rotated_opening(handover, prompt) do
    {:ok, %{"text" => brief}} = Fio.Policy.brief(%{})

    brief =
      [brief, Fio.Policy.rotation_text(nil)] |> Enum.reject(&(&1 == "")) |> Enum.join("\n\n")

    Fio.Handovers.opening(brief, handover, "The prompt", prompt)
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
        "backend" => %{
          "type" => "string",
          "description" => "Override the persona's backend. Admin only."
        },
        "options" => @options,
        "wait_seconds" => @wait,
        "label" => %{"type" => "string"},
        "parent_job" => @parent_job,
        "parent" => @parent,
        "idempotency_key" => @idempotency_key
      },
      "required" => ["prompt"]
    },
    output: @job_payload
  )

  @doc "Runs a one-off task."
  @spec run(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def run(args, caller) do
    if parent_job_allowed?(args, caller),
      do: do_run(args, caller),
      else: {:error, :invalid_input, "parent_job is not a running job here (unknown)"}
  end

  defp do_run(%{"prompt" => prompt} = args, caller) do
    start = fn ->
      opts = [
        persona: args["persona"],
        backend: args["backend"],
        options: args["options"] || %{},
        label: args["label"],
        labels: labels("task", args["parent"]),
        actor: role(caller),
        server: Runtime.server()
      ]

      opts = opts |> put_parent_job(args) |> with_scope(caller)

      started(outcome(fn -> GenAgentServer.run(prompt, opts) end), caller)
    end

    Requests.once(
      args["idempotency_key"],
      caller,
      "run",
      args,
      start,
      &started(&1, args, 120, caller)
    )
  end

  # The job a submit or run started, read through the caller's access. Once
  # the job exists the call succeeds: if it cannot be read right now (the
  # scheduler is restarting) the reply still names it, so a retry with the
  # same idempotency_key does not start another.
  defp started(%{"job_id" => id}, args, default_wait, caller) do
    case read_job(id, int(args, "wait_seconds", default_wait), %{}, caller) do
      {:ok, _} = ok -> ok
      _ -> {:ok, %{"job" => %{"id" => id}}}
    end
  end

  tool(:job_cancel,
    description:
      "Cancel a queued job or interrupt a running one. A running job may come back as " <>
        "cancelling (done false) while its agent is interrupted; agents_job_wait gives its " <>
        "final status.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{"job_id" => @job_id},
      "required" => ["job_id"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "job" => @object,
        "done" => %{"type" => "boolean"},
        "message" => %{"type" => "string"}
      },
      "required" => ["job"]
    }
  )

  @doc "Cancels a job."
  @spec job_cancel(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def job_cancel(%{"job_id" => id}, caller) do
    access = access(caller)

    if visible?(id, access) do
      opts = with_scope([actor: role(caller), server: Runtime.server()], caller)

      cancelled(outcome(fn -> GenAgentServer.cancel(id, opts) end), access, caller)
    else
      error({:error, {:unknown_job, id}}, caller)
    end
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

  defp read_opts(caller), do: with_scope([server: Runtime.server(), role: role(caller)], caller)

  # Who the caller is for visibility and projection: admin, the shared scoped
  # token (gen_agent_server's runner) or a named principal's scope.
  defp access(caller), do: scope(caller) || role(caller)

  # A named scoped principal's gen_agent_server scope; nil for admin and for
  # the shared scoped token. A principal whose scope cannot be built reaches
  # nothing (Runtime refuses to start with one, so this is a guard).
  defp scope(%{"access" => "scoped", "principal" => name})
       when is_binary(name) and name not in ["", "scoped"] do
    with %{} = config <- Tokens.scope(name),
         {:ok, scope} <- Scope.new(name, config) do
      scope
    else
      _ -> %Scope{name: name}
    end
  end

  defp scope(_caller), do: nil

  defp with_scope(opts, caller) do
    case scope(caller) do
      nil -> opts
      scope -> Keyword.put(opts, :scope, scope)
    end
  end

  defp scope_unsupported(tool),
    do: {:error, :forbidden, "#{tool} is not available to scoped principals yet"}

  defp read_job(id, seconds, args, caller) do
    role = access(caller)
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
      {:ok, job} ->
        job = project(job, role)
        {:ok, settled(job["status"], GenAgentServer.JobView.apply(job, view), seconds)}

      error ->
        error(error, caller)
    end
  catch
    # The job scheduler restarted while we waited.
    :exit, _ -> {:error, :unavailable, "the job scheduler is restarting; try again"}
  end

  defp settled(status, job, seconds) when status in @active do
    reply = %{"job" => job, "done" => false}

    if seconds > 0,
      do:
        Map.put(reply, "message", "still #{status} after #{seconds}s; call agents_job_wait again"),
      else: reply
  end

  defp settled(_status, job, _seconds), do: %{"job" => job, "done" => true}

  # Which jobs a caller may see, by gen_agent_server's rules: a runner its
  # own jobs and jobs on an agent launch it reaches now
  # (runner_job_visibility, :reachable by default); a scope its own jobs, its
  # session agent's and those on agents it reaches. Lists come filtered.
  defp visible?(_id, :admin), do: true

  defp visible?(id, %Scope{} = scope),
    do: GenAgentServer.job_visible_to_scope?(id, scope, server: Runtime.server())

  defp visible?(id, :runner),
    do: not GenAgentServer.job_hidden_from_runners?(id, server: Runtime.server())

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

  # What the caller may read of a job: gen_agent_server's RunnerView, the
  # rule its MCP adapter applies (full details only on the caller's own
  # jobs, safe error codes, hidden lineage links and labels as nil or gone).
  defp project(job, access), do: RunnerView.job(job, view_opts(access))

  defp list_entry(job, _access, %{"view" => "summary"}), do: job

  defp list_entry(job, access, _args),
    do:
      job |> RunnerView.list_entry(view_opts(access)) |> Map.merge(Map.take(job, ~w(kind parent)))

  defp view_opts(:admin), do: [actor: :admin, server: Runtime.server()]
  defp view_opts(:runner), do: [actor: :runner, server: Runtime.server()]
  defp view_opts(%Scope{} = scope), do: [scope: scope, server: Runtime.server()]

  # Whether a principal started the job (it may delegate from its own jobs).
  defp own?(id, %Scope{name: name}),
    do: GenAgentServer.job_private(id, :principal, server: Runtime.server()) == name

  # Each job gets its kind and parent from its labels, a snapshot of its
  # agent's labels at submit. A caller who may not see a job's labels gets
  # nil, as gen_agent_server's own projection hides them. Jobs recorded
  # before job labels (no "labels" key) keep fio's earlier rule: their
  # agent's labels or fio's row, for whoever can see the job.
  defp with_job_meta(jobs, access) do
    opts = [server: Runtime.server()]
    fulls = Enum.map(jobs, &full_job(&1, opts))

    fallback =
      fulls
      |> Enum.reject(&Map.has_key?(&1, "labels"))
      |> Enum.map(& &1["agent"])
      |> legacy_meta()

    jobs
    |> Enum.zip(fulls)
    |> Enum.map(fn {job, full} -> Map.merge(job, job_meta(full, job, fallback, access)) end)
  end

  defp job_meta(%{"labels" => labels} = full, job, _fallback, access) do
    if is_map(labels) and labels_visible?(full["id"] || job["id"], access),
      do: %{"kind" => labels[@kind_label], "parent" => labels[@parent_label]},
      else: @no_meta
  end

  defp job_meta(full, _job, fallback, _access), do: fallback[full["agent"]] || @no_meta

  # Kind and parent of jobs without labels, by agent name.
  defp legacy_meta(agents) do
    names = agents |> Enum.filter(&is_binary/1) |> Enum.uniq()
    rows = Meta.for_agents(names)

    # Listing agents asks each one for its status: only when some has no row.
    live =
      if Enum.all?(names, &Map.has_key?(rows, &1)),
        do: %{},
        else: GenAgentServer.list_agents(server: Runtime.server()) |> Map.new(&{&1["name"], &1})

    Map.new(names, &{&1, meta_of(live[&1] || %{"name" => &1}, rows)})
  end

  defp labels_visible?(_id, :admin), do: true
  defp labels_visible?(nil, _access), do: false

  defp labels_visible?(id, :runner),
    do: GenAgentServer.job_labels_visible?(id, actor: :runner, server: Runtime.server())

  defp labels_visible?(id, %Scope{} = scope),
    do: GenAgentServer.job_labels_visible?(id, scope: scope, server: Runtime.server())

  defp filter_parent(jobs, nil), do: jobs
  defp filter_parent(jobs, parent), do: Enum.filter(jobs, &(&1["parent"] == parent))

  defp put_parent_job(opts, %{"parent_job" => id}) when is_binary(id),
    do: Keyword.put(opts, :parent_job, id)

  defp put_parent_job(opts, _args), do: opts

  # A scoped caller may delegate only from a job a scoped caller started, so
  # it cannot attach work to an admin's job or use up its delegation budget.
  # A named principal likewise only from its own jobs, or a job of its
  # session agent (which gen_agent_server also sets as parent by itself).
  defp parent_job_allowed?(%{"parent_job" => id}, caller) when is_binary(id) do
    case access(caller) do
      :admin -> true
      :runner -> shared_runner_job?(id)
      %Scope{} = scope -> own?(id, scope) or session_job?(id, scope)
    end
  end

  defp parent_job_allowed?(_args, _caller), do: true

  # Started through the shared scoped token: by a runner, not by a principal.
  defp shared_runner_job?(id) do
    opts = [server: Runtime.server()]

    GenAgentServer.job_created_by(id, opts) == :runner and
      is_nil(GenAgentServer.job_private(id, :principal, opts))
  end

  defp session_job?(_id, %Scope{session_agent: nil}), do: false

  defp session_job?(id, %Scope{session_agent: agent}) do
    match?({:ok, %{"agent" => ^agent}}, GenAgentServer.get_job(id, server: Runtime.server()))
  end

  # A call into the job scheduler that exited: Jobs restarted or is not
  # there. gen_agent_server decides acceptance against each call's own
  # deadline, so a stall or backlog is refused cleanly and never accepted
  # late; only an exit leaves the outcome open.
  defp outcome(call) do
    call.()
  catch
    :exit, _ -> :unknown
  end

  defp started({:ok, id}, _caller), do: {:ok, %{"job_id" => id}}
  defp started(:unknown, _caller), do: unknown_outcome()
  defp started(error, caller), do: error(error, caller)

  defp cancelled(:unknown, _access, _caller),
    do:
      {:error, :unavailable,
       "the job scheduler did not answer; check the job with agents_job_get"}

  # cancel answers within the job store's deadline, so the job may not be
  # settled yet: "cancelling" (an interrupt is out to the agent), or still
  # running (the interrupt was refused or failed, or its outcome write is
  # still out). done says which; agents_job_wait gives the final status.
  defp cancelled({:ok, %{"status" => status} = job}, access, _caller)
       when status not in @terminal,
       do:
         {:ok,
          %{
            "job" => project(job, access),
            "done" => false,
            "message" => cancel_message(status)
          }}

  defp cancelled(result, access, caller),
    do: reply(result, caller, &%{"job" => project(&1, access), "done" => true})

  defp cancel_message("cancelling"),
    do: "the job is still stopping; call agents_job_wait for its final status"

  defp cancel_message(status),
    do:
      "the job is still #{status}: it could not be stopped yet; call agents_job_wait for its " <>
        "final status, or cancel again"

  # The idempotency key stays claimed (Requests keeps a :keep_claim result),
  # so a retry within the stale-claim window is told to wait, not run twice.
  defp unknown_outcome,
    do:
      {:keep_claim, :unavailable,
       "the job scheduler did not answer, so the outcome is unknown; check agents_job_list " <>
         "before trying again"}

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

  # Kind and parent from the agent's labels. An agent fio started before
  # labels existed, or a one-off run agent (runs take no labels yet), has
  # them in fio's table instead.
  defp with_meta(agents) do
    names = agents |> Enum.map(& &1["name"]) |> Enum.filter(&is_binary/1)
    rows = Meta.for_agents(names)
    Enum.map(agents, &Map.merge(&1, meta_of(&1, rows)))
  end

  defp meta_of(agent, rows) do
    labels = agent["labels"] || %{}

    case labels[@kind_label] do
      nil -> rows[agent["name"]] || %{"kind" => nil, "parent" => nil}
      kind -> %{"kind" => kind, "parent" => labels[@parent_label]}
    end
  end

  defp labels(kind, nil), do: %{@kind_label => kind}
  defp labels(kind, parent), do: %{@kind_label => kind, @parent_label => parent}

  # Set only by `Fio.Owners`, with an atom key no MCP argument can carry: the
  # mark that the owner holds this agent.
  defp owner_label(labels, %{owner: owner}) when is_binary(owner),
    do: Map.put(labels, @owner_label, owner)

  defp owner_label(labels, _args), do: labels

  @doc "The owner that holds an agent (its `fio.owner` label), from an agent map."
  @spec owner_of(map()) :: String.t() | nil
  def owner_of(agent), do: get_in(agent, ["labels", @owner_label])

  # ------------------------------------------------------------- errors

  # gen_agent_server errors as fio's error shape. Messages are written here
  # from the error's tag and the names the server put in it, never copied
  # from a backend. Admins get the reason itself for anything not listed.
  @not_found ~w(unknown_persona unknown_agent unknown_job unknown_backend unknown_task)a
  @conflict ~w(already_exists persona_in_use persona_cycle invalid_descendant)a
  @invalid_options ~w(invalid_option unknown_option reserved_option redacted_option_without_value
                      runner_forbidden_options runner_options_without_schema invalid_options
                      backend_error invalid_name invalid_extends persona_chain_too_deep
                      hooks_unavailable hooks_unsupported_backend)a
  @invalid_options_atoms ~w(hooks_require_runner_access hooks_with_settings hooks_with_bare)a
  @limit ~w(max_agents max_ephemeral queue_full inbox_full)a
  @not_delivered ~w(delivery_failed hooks_not_enabled message_agent_not_running)a

  # An error the server found in a runner's options arrives wrapped; the code
  # is the same, and scoped callers still get no detail.
  defp error({:error, {:server_error, inner}}, caller) do
    case error({:error, inner}, caller) do
      {:error, :internal, _} ->
        {:error, :invalid_options, "invalid options" <> detail(inner, caller)}

      mapped ->
        mapped
    end
  end

  defp error({:error, {:admin_only, tool}}, _caller),
    do: {:error, :forbidden, "#{tool} needs admin access"}

  defp error({:error, {:message_too_large, _}}, _caller),
    do: {:error, :invalid_input, "text is longer than 4096 bytes"}

  defp error({:error, {:invalid_message, field}}, _caller),
    do: {:error, :invalid_input, "invalid #{field}"}

  defp error({:error, reason}, caller) when is_tuple(reason) and tuple_size(reason) >= 2,
    do: tagged(elem(reason, 0), reason, caller)

  defp error({:error, :busy}, _caller),
    do: {:error, :conflict, "the agent is busy with a turn; pass force to interrupt it"}

  defp error({:error, reason}, caller) when reason in @invalid_options_atoms,
    do: {:error, :invalid_options, "#{reason}" <> detail(reason, caller)}

  defp error({:error, :options_must_be_an_object}, _caller),
    do: {:error, :invalid_input, "options must be an object"}

  defp error({:error, :not_alive}, _caller),
    do: {:error, :not_delivered, "the agent is not running"}

  defp error({:error, :runner_persona_required}, _caller),
    do: {:error, :invalid_options, "scoped callers must name a persona"}

  defp error({:error, :runner_backend_override}, _caller),
    do: {:error, :invalid_options, "scoped callers may not override the backend"}

  defp error({:error, :invalid_view}, _caller),
    do: {:error, :invalid_input, ~s(view must be "full" or "summary")}

  defp error({:error, :invalid_limit}, _caller),
    do: {:error, :invalid_input, "limit is out of range"}

  # The job could not be written to the job log, so it was not accepted:
  # nothing runs, and the same call can be made again.
  defp error({:error, :job_store_unavailable}, _caller),
    do:
      {:error, :unavailable,
       "the job could not be saved, so it was not accepted; nothing is running, try again"}

  defp error({:error, reason}, caller)
       when reason in [:manager_unavailable, :server_unavailable],
       do: {:error, :unavailable, "the agent runner is unavailable" <> detail(reason, caller)}

  defp error({:error, %GenAgent.Backend.Error{} = e}, caller),
    do: {:error, :unavailable, "backend error #{e.kind}" <> detail(e.message, caller)}

  defp error({:error, reason}, caller),
    do: {:error, :internal, "request failed" <> unmapped(reason, caller)}

  defp tagged(tag, reason, _caller) when tag in @not_found,
    do: {:error, :not_found, "#{noun(tag)} #{inspect(elem(reason, 1))} not found"}

  defp tagged(tag, reason, caller) when tag in @conflict,
    do: {:error, :conflict, "#{tag}" <> detail(reason, caller)}

  defp tagged(tag, reason, caller) when tag in @invalid_options,
    do: {:error, :invalid_options, "#{tag}" <> detail(reason, caller)}

  defp tagged(tag, reason, caller) when tag in @limit,
    do: {:error, :limit_reached, "#{tag}" <> detail(reason, caller)}

  defp tagged(tag, reason, caller) when tag in @not_delivered,
    do: {:error, :not_delivered, "#{tag}" <> detail(reason, caller)}

  defp tagged(:backend_start_failed, reason, caller),
    do: {:error, :unavailable, "the agent could not be started" <> detail(reason, caller)}

  defp tagged(:delegation_limit, {_, what, max}, _caller),
    do: {:error, :limit_reached, "delegation limit reached: #{what} at most #{max}"}

  defp tagged(:invalid_parent_job, {_, why}, _caller),
    do: {:error, :invalid_input, "parent_job is not a running job here (#{why})"}

  defp tagged(:invalid_labels, {_, {:value, @parent_label}}, _caller),
    do:
      {:error, :invalid_input,
       "parent must be at most 256 bytes of text without control characters"}

  defp tagged(:invalid_labels, reason, caller),
    do: {:error, :invalid_input, "the agent's labels cannot be saved" <> detail(reason, caller)}

  defp tagged(_tag, reason, caller),
    do: {:error, :internal, "request failed" <> unmapped(reason, caller)}

  # Admins see the server's reason; scoped callers never see more than the code.
  defp detail(reason, %{"access" => "admin"}),
    do: ": " <> inspect(reason, limit: 20, printable_limit: 500)

  defp detail(_reason, _caller), do: ""

  # For reasons fio does not map itself: admins see the reason, others get
  # gen_agent_server's runner-safe text (only errors the server produced are
  # described, never backend text).
  defp unmapped(reason, %{"access" => "admin"} = caller), do: detail(reason, caller)

  defp unmapped(reason, _caller) do
    case RunnerView.error_text(reason, actor: :runner) do
      "request failed (request_failed)" -> ""
      text -> ": " <> text
    end
  end

  defp noun(tag), do: tag |> Atom.to_string() |> String.replace_prefix("unknown_", "")
end
