defmodule Fio.Owners do
  @moduledoc """
  The Owners facility: the registry of owners. See "Owners" in
  `docs/fio2/design.md`.

  Record: Owner `{id, name, kind: repo | project | topic, subject, checkouts,
  persona, agent, state, node}`.

  An owner is a long-running agent responsible for one subject: a
  repository, a set of repositories, or a topic. Nothing assumes one owner
  per repository or one repository per owner. Its agent is the named
  gen_agent_server agent `owner-<name>` (kind `owner`, parent `leader`),
  started through `Fio.Agents` on the first `owners_ask` and resumed by
  gen_agent_server after a restart.

  Every ask is recorded with who made the call and its tags (such as
  `asked_by:<owner id>` when the leader relays an ask from another owner).
  Every write appends to Activity and is broadcast on `Fio.PubSub` (topic
  `owners`) as `{:owners, change}`.

  Owners do not have their own principal yet (design.md, Owners: deferred):
  a caller's identity comes from the leader's call, never from the token.
  """

  use Fio.Facility,
    name: "owners",
    description: "The registry of owners: subject, kind, checkouts, persona, state.",
    errors: [
      :not_found,
      :conflict,
      :invalid_options,
      :limit_reached,
      :not_delivered,
      :unavailable
    ]

  import Ecto.Query, only: [from: 2]

  alias Fio.Context.Keys
  alias Fio.Handovers.Handover
  alias Fio.Owners.{Ask, Owner, Signal}
  alias Fio.Repo

  @admin [:admin]
  @read [:admin, :scoped]
  @max_tags 16
  @admin_caller %{"access" => "admin", "principal" => ""}

  @name %{
    "type" => "string",
    "description" => "Owner name, or its id: a-z, 0-9 and inner dashes, at most 42 characters."
  }
  @kind %{"type" => "string", "enum" => Owner.kinds()}
  @checkouts %{
    "type" => "array",
    "items" => %{"type" => "string"},
    "description" => "Paths of the owner's working copies on this node."
  }
  @owner %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "name" => %{"type" => "string"},
      "kind" => @kind,
      "subject" => %{"type" => "string"},
      "checkouts" => %{"type" => "array", "items" => %{"type" => "string"}},
      "persona" => %{"type" => "string"},
      "agent" => %{"type" => "string"},
      "state" => %{"type" => "string", "enum" => ~w(active paused retired)},
      "epoch" => %{
        "type" => "integer",
        "description" => "Raised by one at each owners_rotate (design.md, Session rotation)."
      },
      "node" => %{"type" => "string"},
      "signal" => %{
        "type" => "string",
        "enum" => ~w(needs_answer approval failing working paused quiet),
        "description" =>
          "Derived, never stored: the first that applies of needs_answer (an open ask from it or its tasks), approval (an open gate), failing (an open alert), working, paused, quiet. In owners_get and owners_list."
      }
    },
    "required" => ~w(id name kind subject checkouts persona agent state epoch node)
  }
  @owner_payload %{
    "type" => "object",
    "properties" => %{"owner" => @owner},
    "required" => ["owner"]
  }
  @ask %{
    "type" => "object",
    "properties" => %{
      "job_id" => %{"type" => "string"},
      "epoch" => %{"type" => "integer"},
      "stale" => %{
        "type" => "boolean",
        "description" =>
          "Sent before the owner's current epoch: its answer is from an old session."
      },
      "owner" => %{"type" => "string"},
      "tags" => %{"type" => "array", "items" => %{"type" => "string"}},
      "started_by" => %{"type" => "string"},
      "at" => %{"type" => "string"}
    },
    "required" => ~w(job_id epoch stale owner tags started_by at)
  }
  @handover %{
    "type" => ["object", "null"],
    "properties" => %{
      "epoch" => %{"type" => ["integer", "null"]},
      "note" => %{"type" => ["string", "null"], "description" => "Admins only."},
      "written_by" => %{"type" => "string"},
      "at" => %{"type" => "string"},
      "applied_at" => %{"type" => ["string", "null"]},
      "delivered_at" => %{"type" => ["string", "null"]}
    }
  }

  @doc "The PubSub topic owner changes are broadcast on."
  @spec topic() :: String.t()
  def topic, do: "owners"

  @doc "Subscribes the calling process to `{:owners, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Phoenix.PubSub.subscribe(Fio.PubSub, topic())

  tool(:create,
    description:
      "Register an owner: a long-running agent for one subject (a repository, a set of " <>
        "repositories or a topic). Its agent starts on the first owners_ask.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "name" => @name,
        "kind" => @kind,
        "subject" => %{
          "type" => "string",
          "description" => "What it owns, such as joshrotenberg/fio or cars."
        },
        "checkouts" => @checkouts,
        "persona" => %{"type" => "string", "description" => "Persona the owner's agent runs."}
      },
      "required" => ["name", "kind", "subject", "persona"]
    },
    output: @owner_payload
  )

  @doc "Registers an owner."
  @spec create(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def create(args, caller) do
    changeset = Owner.create_changeset(args)

    if changeset.valid?,
      do: locked(args["name"], fn -> do_create(changeset, args, caller) end),
      else: {:error, :invalid_input, describe(changeset)}
  end

  defp do_create(changeset, args, caller) do
    agent = Ecto.Changeset.get_field(changeset, :agent)

    cond do
      Repo.get(Owner, args["name"]) ->
        {:error, :conflict, "owner #{args["name"]} already exists"}

      agent_exists?(agent, caller) ->
        {:error, :conflict, "an agent named #{agent} already exists; choose another owner name"}

      persona_missing?(args["persona"], caller) ->
        {:error, :invalid_input, "persona #{inspect(args["persona"])} not found"}

      true ->
        owner = Repo.insert!(changeset)

        changed(
          owner,
          "owner_created",
          "owner #{owner.name} created for #{owner.subject}",
          caller
        )

        {:ok, %{"owner" => Owner.to_data(owner)}}
    end
  end

  tool(:get,
    description: "One owner, with its recent asks (newest first) and its latest handover note.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{"name" => @name},
      "required" => ["name"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "owner" => @owner,
        "asks" => %{"type" => "array", "items" => @ask},
        "handover" => @handover
      },
      "required" => ["owner", "asks", "handover"]
    }
  )

  @doc "One owner and its recent asks."
  @spec get(map()) :: Fio.Facility.result()
  def get(args, caller \\ @admin_caller)

  def get(%{"name" => name}, caller) do
    with {:ok, owner} <- fetch(name) do
      asks =
        from(a in Ask, where: a.owner == ^owner.name, order_by: [desc: a.inserted_at], limit: 10)
        |> Repo.all()
        |> Enum.map(&Ask.to_data(&1, owner.epoch))

      handover =
        Fio.Handovers.latest("owner", owner.name) |> Handover.to_data() |> redact(caller)

      owner_data =
        Map.put(Owner.to_data(owner), "signal", Signal.of(owner, Signal.inputs()))

      {:ok, %{"owner" => owner_data, "asks" => asks, "handover" => handover}}
    end
  end

  tool(:list,
    description: "Owners on this node, by name. Retired owners only with include_retired.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "kind" => @kind,
      "subject" => %{"type" => "string", "description" => "Only owners of this subject."},
      "include_retired" => %{"type" => "boolean"}
    },
    output: %{
      "type" => "object",
      "properties" => %{"owners" => %{"type" => "array", "items" => @owner}},
      "required" => ["owners"]
    }
  )

  @doc "Owners on this node."
  @spec list(map()) :: Fio.Facility.result()
  def list(args) do
    owners =
      from(o in Owner, order_by: o.name)
      |> Repo.all()
      |> Enum.filter(fn o ->
        (args["include_retired"] == true or o.state != "retired") and
          (is_nil(args["kind"]) or o.kind == args["kind"]) and
          (is_nil(args["subject"]) or o.subject == args["subject"])
      end)

    inputs = Signal.inputs()
    owners = Enum.map(owners, &Map.put(Owner.to_data(&1), "signal", Signal.of(&1, inputs)))

    {:ok, %{"owners" => owners}}
  end

  tool(:update,
    description:
      "Change an owner's kind, subject, checkouts or persona. A persona change restarts a " <>
        "running agent with it; the conversation is kept unless the backend changes.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "name" => @name,
        "kind" => @kind,
        "subject" => %{"type" => "string"},
        "checkouts" => @checkouts,
        "persona" => %{"type" => "string"}
      },
      "required" => ["name"]
    },
    output: @owner_payload
  )

  @doc "Updates an owner."
  @spec update(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def update(%{"name" => name} = args, caller) do
    with {:ok, owner} <- fetch(name) do
      locked(owner.name, fn -> do_update(owner.name, args, caller) end)
    end
  end

  defp do_update(name, args, caller) do
    with {:ok, owner} <- fetch(name),
         :ok <- not_retired(owner),
         changeset = Owner.update_changeset(owner, args),
         :ok <- valid(changeset),
         :ok <- persona_exists(changeset, caller),
         :ok <- update_agent(owner, changeset, caller) do
      owner = Repo.update!(changeset)
      changed(owner, "owner_updated", "owner #{name} updated", caller)
      {:ok, %{"owner" => Owner.to_data(owner)}}
    end
  end

  tool(:pause,
    description:
      "Pause an owner: asks are refused until owners_resume. Its agent keeps its session.",
    access: @admin,
    input: %{"type" => "object", "properties" => %{"name" => @name}, "required" => ["name"]},
    output: @owner_payload
  )

  @doc "Pauses an owner."
  @spec pause(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def pause(%{"name" => name}, caller), do: set_state(name, "paused", ["active"], caller)

  tool(:resume,
    description: "Resume a paused owner.",
    access: @admin,
    input: %{"type" => "object", "properties" => %{"name" => @name}, "required" => ["name"]},
    output: @owner_payload
  )

  @doc "Resumes a paused owner."
  @spec resume(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def resume(%{"name" => name}, caller), do: set_state(name, "active", ["paused"], caller)

  tool(:retire,
    description:
      "Retire an owner: its agent is stopped and asks are refused. The record and its asks " <>
        "are kept.",
    access: @admin,
    input: %{"type" => "object", "properties" => %{"name" => @name}, "required" => ["name"]},
    output: @owner_payload
  )

  @doc "Retires an owner and stops its agent."
  @spec retire(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def retire(%{"name" => name}, caller) do
    with {:ok, owner} <- fetch(name) do
      locked(owner.name, fn -> do_retire(owner.name, caller) end)
    end
  end

  defp do_retire(name, caller) do
    with {:ok, owner} <- fetch(name),
         :ok <- not_retired(owner),
         :ok <- stop_agent(owner, caller) do
      :ok = Keys.revoke("owner", owner.name)
      put_state(owner, "retired", ["active", "paused"], caller)
    end
  end

  tool(:rotate,
    description:
      "Rotate an owner's session: write a handover note, raise its epoch, and give the next " <>
        "ask a fresh session that opens with the Policy brief and the note. Refused while an " <>
        "ask of the current epoch is in flight unless force; a forced rotate cancels nothing, " <>
        "and those asks finish under the old session and read as stale.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "name" => @name,
        "note" => %{
          "type" => "string",
          "minLength" => 1,
          "maxLength" => 20_000,
          "description" => "What is in flight, open questions, next steps."
        },
        "force" => %{"type" => "boolean"}
      },
      "required" => ["name", "note"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "owner" => @owner,
        "handover" => @handover,
        "in_flight" => %{
          "type" => "array",
          "items" => %{"type" => "string"},
          "description" => "Jobs of the old epoch still running; the session resets after them."
        }
      },
      "required" => ["owner", "handover", "in_flight"]
    }
  )

  @doc "Rotates an owner's session."
  @spec rotate(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def rotate(%{"name" => name, "note" => note} = args, caller) do
    with :ok <- shared_or_admin(caller),
         {:ok, owner} <- fetch(name),
         :ok <- own_session(owner, caller) do
      locked(owner.name, fn -> do_rotate(owner.name, note, args["force"] == true, caller) end)
    end
  end

  defp do_rotate(name, note, force?, caller) do
    with {:ok, owner} <- fetch(name),
         :ok <- not_retired(owner),
         in_flight = in_flight(owner, owner.epoch, caller),
         :ok <- rotatable(owner, in_flight, force?),
         :ok <- held_if_running(owner),
         {:ok, owner} <- bump(owner, note, in_flight, caller) do
      _ = apply_rotation(owner, caller)
      handover = Fio.Handovers.latest("owner", owner.name)

      {:ok,
       %{
         "owner" => Owner.to_data(owner),
         "handover" => Handover.to_data(handover),
         "in_flight" => in_flight
       }}
    end
  end

  # The epoch, the note (which marks the reset as pending) and the Activity
  # record land together or not at all.
  # The event and the broadcast go out only after the commit.
  defp bump(owner, note, in_flight, caller) do
    result =
      Repo.transaction(fn ->
        owner = owner |> Ecto.Changeset.change(epoch: owner.epoch + 1) |> Repo.update!()
        Fio.Handovers.write("owner", owner.name, owner.epoch, note, who(caller))
        {:ok, event} = rotated(owner, in_flight, caller)
        {owner, event}
      end)

    with {:ok, {owner, event}} <- result do
      Fio.Activity.publish(event)
      broadcast(%{"kind" => "owner_rotated", "owner" => owner.name, "epoch" => owner.epoch})
      {:ok, owner}
    end
  end

  # An agent of the owner's name that this owner did not start is never reset.
  defp held_if_running(owner) do
    case Fio.Agents.agent_get(%{"agent" => owner.agent}, @admin_caller) do
      {:ok, %{"agent" => agent}} -> held(owner, agent)
      _ -> :ok
    end
  end

  # Owners share the scoped token; a named scoped principal has no owner
  # scope yet (design.md, Owners: deferred), so it may not rotate anyone.
  defp shared_or_admin(%{"access" => access, "principal" => p})
       when access in ["scoped", "runner"] and is_binary(p) and p not in ["", access],
       do: {:error, :forbidden, "named principals cannot rotate owners yet"}

  defp shared_or_admin(_caller), do: :ok

  # A scoped caller rotates only its own owner, named by its context key.
  defp own_session(owner, %{"access" => "scoped"} = caller) do
    case Keys.resolve(caller["context_key_hash"]) do
      {"owner", name} when name == owner.name -> :ok
      {"owner", name} -> {:error, :forbidden, "owner #{name} cannot rotate owner #{owner.name}"}
      _ -> {:error, :forbidden, "a context key is required: rotate from the owner's own session"}
    end
  end

  defp own_session(_owner, _caller), do: :ok

  # The note opens the owner's next session; only admins read it back.
  defp redact(nil, _caller), do: nil
  defp redact(handover, %{"access" => "admin"}), do: handover
  defp redact(handover, _caller), do: Map.put(handover, "note", nil)

  defp rotatable(_owner, [], _force?), do: :ok
  defp rotatable(_owner, _in_flight, true), do: :ok

  defp rotatable(owner, in_flight, false),
    do:
      {:error, :conflict,
       "owner #{owner.name} has asks in flight (#{Enum.join(in_flight, ", ")}); " <>
         "wait for them or pass force"}

  @doc "Owners with an ask whose job is in `running` (a set of job ids), for activity_now."
  @spec asking(MapSet.t()) :: [map()]
  def asking(running) do
    from(a in Ask, order_by: [desc: a.inserted_at], limit: 200)
    |> Repo.all()
    |> Enum.filter(&MapSet.member?(running, &1.job_id))
    |> Enum.map(&%{"owner" => &1.owner, "job_id" => &1.job_id, "epoch" => &1.epoch})
  end

  # Asks of `epoch` or earlier whose jobs have not settled.
  defp in_flight(owner, epoch, caller) do
    from(a in Ask,
      where: a.owner == ^owner.name and a.epoch <= ^epoch,
      order_by: [desc: a.inserted_at],
      limit: 50,
      select: a.job_id
    )
    |> Repo.all()
    |> Enum.filter(&running?(&1, caller))
  end

  # Internal reads and the reset run as admin: a scoped owner may ask for its
  # own rotation, and that must not depend on what its token can read.
  defp running?(job_id, _caller) do
    case Fio.Agents.job_get(%{"job_id" => job_id}, @admin_caller) do
      {:ok, %{"job" => %{"status" => status}}} -> status in ~w(queued running)
      _ -> false
    end
  end

  # The session resets once no ask of an older epoch is in flight. Until
  # then a new ask is refused, so it never runs in the old session.
  defp apply_rotation(owner, caller) do
    case Fio.Handovers.pending("owner", owner.name) do
      nil ->
        :ok

      _handover ->
        case in_flight(owner, owner.epoch - 1, caller) do
          [] ->
            reset_session(owner, caller)

          jobs ->
            {:error, :conflict,
             "owner #{owner.name} is rotating: asks from the old session are still running " <>
               "(#{Enum.join(jobs, ", ")})"}
        end
    end
  end

  # The fresh session gets a new context key; the old one stops working.
  defp reset_session(owner, _caller) do
    # The new key is installed with the reset; the old one is revoked only
    # once the agent has it. Other options the agent has are kept.
    case install_key(owner, owner.persona, %{"reset_session" => true}, false) do
      {:ok, _} -> Fio.Handovers.applied("owner", owner.name)
      # Not running: its next start is a fresh session anyway.
      {:error, :not_found, _} -> Fio.Handovers.applied("owner", owner.name)
      error -> error
    end
  end

  # Gives the owner's agent a new context key (with `persona`'s connection),
  # then revokes the older keys; if the agent does not take it, the new key
  # is revoked instead and the old one keeps working.
  defp install_key(owner, persona, extra, replace?) do
    key = Keys.issue("owner", owner.name)

    result =
      with {:ok, options} <- Fio.Agents.connection_options(persona, :scoped, key) do
        update =
          extra
          |> Map.merge(%{"agent" => owner.agent, "options" => options})
          |> then(&if(replace?, do: Map.put(&1, "replace_options", true), else: &1))

        Fio.Agents.agent_update(update, @admin_caller)
      end

    case result do
      {:ok, _} -> Keys.revoke_others("owner", owner.name, key)
      _ -> Keys.revoke_key(key)
    end

    result
  end

  defp rotated(owner, in_flight, caller) do
    summary =
      "#{who(caller)} rotated owner #{owner.name} to epoch #{owner.epoch}" <>
        if(in_flight == [],
          do: "",
          else: " (#{length(in_flight)} asks finish under the old session)"
        )

    Fio.Activity.record(%{
      "facility" => "owners",
      "kind" => "owner_rotated",
      "subject" => Fio.Node.id("owner", owner.name),
      "summary" => summary
    })
  end

  tool(:ask,
    description:
      "Send a prompt to an owner and get its job back. The owner's agent starts on first use. " <>
        "tags are recorded with the ask, such as asked_by:<owner id> when relaying an ask " <>
        "from another owner.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "name" => @name,
        "prompt" => %{"type" => "string"},
        "tags" => %{
          "type" => "array",
          "items" => %{"type" => "string", "minLength" => 1, "maxLength" => 256},
          "maxItems" => @max_tags
        },
        "wait_seconds" => %{
          "type" => "integer",
          "minimum" => 0,
          "maximum" => 600,
          "description" => "Wait up to this long for the job to settle (default 0)."
        },
        "idempotency_key" => %{
          "type" => "string",
          "description" => "A repeat with the same key returns the first job."
        }
      },
      "required" => ["name", "prompt"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "owner" => @owner,
        "ask" => @ask,
        "job" => %{"type" => "object"}
      },
      "required" => ["owner", "ask", "job"]
    }
  )

  @doc "Sends a prompt to an owner's agent, starting it if needed."
  @spec ask(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def ask(%{"name" => name, "prompt" => prompt} = args, caller) do
    tags = Map.get(args, "tags", [])

    with {:ok, owner} <- fetch(name),
         {:ok, owner, ask, job} <-
           locked(owner.name, fn -> start_ask(owner.name, prompt, tags, args, caller) end) do
      job = wait(job, args["wait_seconds"] || 0, caller)
      # The epoch now, so an answer from before a rotation reads as stale.
      {:ok, current} = fetch(owner.name)

      {:ok,
       %{
         "owner" => Owner.to_data(current),
         "ask" => Ask.to_data(ask, current.epoch),
         "job" => job
       }}
    end
  end

  # Under the owner's lock, so a retire or pause cannot slip between the state
  # check and the submit. The ask is recorded before any wait, so a caller
  # that gives up still leaves it and its tags behind.
  defp start_ask(name, prompt, tags, args, caller) do
    with {:ok, owner} <- fetch(name),
         :ok <- askable(owner) do
      request = args["idempotency_key"] && ask_key(owner, args["idempotency_key"], tags)

      case request && Repo.get_by(Ask, request_key: request) do
        nil ->
          new_ask(owner, prompt, tags, request, caller)

        ask ->
          replay(owner, ask, prompt, caller)
      end
    end
  end

  defp replay(owner, %Ask{request_hash: first} = ask, prompt, caller) do
    if first in [nil, prompt_hash(prompt)],
      do: repeated_ask(owner, ask, caller),
      else:
        {:error, :conflict,
         "idempotency_key was first used with a different prompt (job #{ask.job_id})"}
  end

  # A repeat returns the first ask and its job; the prompt is not sent
  # again (the brief a new session opens with would differ).
  defp repeated_ask(owner, ask, caller) do
    with {:ok, %{"job" => job}} <- Fio.Agents.job_get(%{"job_id" => ask.job_id}, caller) do
      {:ok, owner, ask, job}
    end
  end

  defp new_ask(owner, prompt0, tags, request, caller) do
    prompt = prompt0

    with :ok <- apply_rotation(owner, caller),
         {:ok, started} <- ensure_agent(owner, caller),
         {:ok, prompt, handover} <- opening(started, owner, prompt),
         {:ok, %{"job" => job}} <- submit(owner, prompt, request, caller),
         :ok <- if(handover, do: Fio.Handovers.carried(handover, job["id"]), else: :ok),
         {:ok, ask, new?} <-
           record_ask(owner, job["id"], tags, request, prompt_hash(prompt0), caller) do
      if new?, do: asked(owner, ask)
      {:ok, owner, ask, job}
    end
  end

  # A session with no conversation yet opens with Policy's brief
  # (agent_start) and the owner's Context brief: a new agent, one whose first prompt was refused, or one a
  # persona change or reset left without a session. One that a rotation
  # started also gets the rules at session_rotate and the handover note.
  defp opening(started, owner, prompt) do
    handover = Fio.Handovers.to_carry("owner", owner.name)

    if started == :running and is_nil(handover) and has_session?(owner),
      do: {:ok, prompt, nil},
      else: opened(owner, handover, prompt)
  end

  # The note counts as delivered once the job carrying it completes
  # (Fio.Handovers.to_carry/2).
  defp opened(owner, handover, prompt) do
    with {:ok, %{"text" => brief}} <- Fio.Policy.brief(%{"owner" => owner.name}) do
      brief = if handover, do: join(brief, Fio.Policy.rotation_text(owner.name)), else: brief
      brief = join(brief, known(Fio.Context.start_brief(owner.name)))
      {:ok, Fio.Handovers.opening(brief, handover, "The ask", prompt), handover}
    end
  end

  defp has_session?(owner) do
    not match?(
      {:ok, %{"agent" => %{"has_session" => false}}},
      Fio.Agents.agent_get(%{"agent" => owner.agent}, @admin_caller)
    )
  end

  defp known(""), do: ""
  defp known(text), do: "## What is known\n\n" <> text

  defp join("", b), do: b
  defp join(a, ""), do: a
  defp join(a, b), do: a <> "\n\n" <> b

  defp asked(owner, ask) do
    Fio.Activity.append(%{
      "facility" => "owners",
      "kind" => "owner_asked",
      "subject" => Fio.Node.id("owner", owner.name),
      "ref" => ask.job_id,
      "summary" => ask_summary(owner.name, ask)
    })

    broadcast(%{"kind" => "owner_asked", "owner" => owner.name, "job_id" => ask.job_id})
  end

  defp wait(job, 0, _caller), do: job

  defp wait(job, seconds, caller) do
    case Fio.Agents.job_wait(%{"job_id" => job["id"], "wait_seconds" => seconds}, caller) do
      {:ok, %{"job" => waited}} -> waited
      _ -> job
    end
  end

  # One owner's writes run one at a time on this node.
  defp locked(name, fun), do: :global.trans({{__MODULE__, name}, self()}, fun, [node()])

  defp persona_missing?(persona, caller),
    do: match?({:error, :not_found, _}, Fio.Agents.persona_get(%{"persona" => persona}, caller))

  defp fetch(name_or_id) when is_binary(name_or_id) do
    name = short_name(name_or_id)

    case Repo.get(Owner, name) do
      nil -> {:error, :not_found, "owner #{inspect(name)} not found"}
      owner -> {:ok, owner}
    end
  end

  # An owner id homed on this node names the same owner as its name.
  defp short_name(name_or_id) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(name_or_id) do
      {:ok, %{"node" => ^node, "kind" => "owner", "local" => name}} -> name
      _ -> name_or_id
    end
  end

  defp agent_exists?(agent, caller),
    do: match?({:ok, _}, Fio.Agents.agent_get(%{"agent" => agent}, caller))

  defp persona_exists(changeset, caller) do
    case Ecto.Changeset.fetch_change(changeset, :persona) do
      {:ok, persona} ->
        if persona_missing?(persona, caller),
          do: {:error, :invalid_input, "persona #{inspect(persona)} not found"},
          else: :ok

      :error ->
        :ok
    end
  end

  defp valid(%{valid?: true}), do: :ok
  defp valid(changeset), do: {:error, :invalid_input, describe(changeset)}

  defp not_retired(%Owner{state: "retired", name: name}),
    do: {:error, :conflict, "owner #{name} is retired"}

  defp not_retired(_owner), do: :ok

  defp askable(%Owner{state: "active"}), do: :ok

  defp askable(%Owner{state: state, name: name}),
    do: {:error, :conflict, "owner #{name} is #{state}; asks are refused"}

  defp set_state(name, state, from, caller) do
    with {:ok, owner} <- fetch(name) do
      locked(owner.name, fn -> refetch_put_state(owner.name, state, from, caller) end)
    end
  end

  defp refetch_put_state(name, state, from, caller) do
    with {:ok, owner} <- fetch(name), do: put_state(owner, state, from, caller)
  end

  defp put_state(owner, state, from, caller) do
    if owner.state in from do
      owner = owner |> Owner.state_changeset(state) |> Repo.update!()
      changed(owner, "owner_" <> verb(state), "owner #{owner.name} #{verb(state)}", caller)
      {:ok, %{"owner" => Owner.to_data(owner)}}
    else
      {:error, :conflict, "owner #{owner.name} is #{owner.state}"}
    end
  end

  defp verb("active"), do: "resumed"
  defp verb(state), do: state

  # The owner's named agent: started on first use; gen_agent_server keeps it
  # across restarts, so later asks find it running.
  defp ensure_agent(owner, caller) do
    case Fio.Agents.agent_get(%{"agent" => owner.agent}, caller) do
      {:ok, %{"agent" => agent}} ->
        with :ok <- held(owner, agent), :ok <- restored(owner), do: {:ok, :running}

      {:error, :not_found, _} ->
        start = %{
          :owner => owner.name,
          "agent" => owner.agent,
          "persona" => owner.persona,
          "kind" => "owner",
          "parent" => "leader"
        }

        key = Keys.issue("owner", owner.name)

        with {:ok, options} <- Fio.Agents.connection_options(owner.persona, :scoped, key),
             {:ok, _} <- Fio.Agents.agent_start(Map.put(start, "options", options), caller) do
          Keys.revoke_others("owner", owner.name, key)
          {:ok, :started}
        else
          error ->
            Keys.revoke_key(key)
            error
        end

      error ->
        error
    end
  end

  # An agent from before context keys (or whose key was lost) gets one
  # without a rotation; its conversation is kept.
  defp restored(owner) do
    if Keys.live?("owner", owner.name) do
      :ok
    else
      case install_key(owner, owner.persona, %{}, false) do
        {:ok, _} -> :ok
        error -> error
      end
    end
  end

  # The agent carries the owner's mark only if this owner started it; an
  # agent of the same name started any other way is never adopted.
  defp held(owner, agent) do
    if Fio.Agents.owner_of(agent) == owner.name,
      do: :ok,
      else:
        {:error, :conflict,
         "agent #{owner.agent} exists but was not started by owner #{owner.name}"}
  end

  # The tags are part of the idempotency key, so a repeat with other tags is
  # a new ask, not a replay that drops them.
  defp submit(owner, prompt, request, caller) do
    submit =
      %{"agent" => owner.agent, "prompt" => prompt, "wait_seconds" => 0}
      |> then(fn s -> if request, do: Map.put(s, "idempotency_key", request), else: s end)

    Fio.Agents.submit(submit, caller)
  end

  defp ask_key(owner, key, tags) do
    digest = :crypto.hash(:sha256, Enum.join(tags, "\n")) |> Base.encode16(case: :lower)
    "owners_ask:#{owner.name}:#{binary_part(digest, 0, 16)}:#{key}"
  end

  defp update_agent(owner, changeset, caller) do
    case Ecto.Changeset.fetch_change(changeset, :persona) do
      {:ok, persona} ->
        update_persona(owner, persona, caller)

      :error ->
        :ok
    end
  end

  defp update_persona(owner, persona, caller) do
    case Fio.Agents.agent_get(%{"agent" => owner.agent}, caller) do
      {:ok, %{"agent" => agent}} ->
        with :ok <- held(owner, agent), do: set_persona(owner, persona, caller)

      # Not started yet: the persona is used when it starts.
      {:error, :not_found, _} ->
        :ok

      error ->
        error
    end
  end

  defp set_persona(owner, persona, _caller) do
    # The connection is rebuilt for the new persona, whose backend may differ.
    persona_updated(owner, install_key(owner, persona, %{"persona" => persona}, true))
  end

  defp persona_updated(owner, result) do
    case result do
      {:ok, %{"warning" => warning}} when is_binary(warning) ->
        {:error, :unavailable, "agent #{owner.agent} updated but not saved: #{warning}"}

      {:ok, _} ->
        :ok

      error ->
        error
    end
  end

  # Only an agent this owner started is stopped. A stop whose state could
  # not be saved would come back after a restart, so it does not retire.
  defp stop_agent(owner, caller) do
    case Fio.Agents.agent_get(%{"agent" => owner.agent}, caller) do
      {:ok, %{"agent" => agent}} ->
        if Fio.Agents.owner_of(agent) == owner.name,
          do: do_stop(owner, caller),
          else: :ok

      {:error, :not_found, _} ->
        :ok

      error ->
        error
    end
  end

  defp do_stop(owner, caller) do
    case Fio.Agents.agent_stop(%{"agent" => owner.agent}, caller) do
      {:ok, %{"warning" => warning}} when is_binary(warning) ->
        {:error, :unavailable, "agent #{owner.agent} stopped but not saved: #{warning}"}

      {:ok, _} ->
        :ok

      {:error, :not_found, _} ->
        :ok

      error ->
        error
    end
  end

  # A repeat with the same idempotency key returns the same job: the first
  # record stays, and only a new record is announced.
  defp prompt_hash(prompt), do: :crypto.hash(:sha256, prompt) |> Base.encode16(case: :lower)

  defp record_ask(owner, job_id, tags, request, request_hash, caller) do
    ask = %Ask{
      request_hash: request_hash,
      job_id: job_id,
      epoch: owner.epoch,
      owner: owner.name,
      tags: tags,
      request_key: request,
      started_by: who(caller),
      inserted_at: DateTime.utc_now()
    }

    case Repo.insert(ask, on_conflict: :nothing, conflict_target: :job_id) do
      {:ok, _} -> existing_or_new(job_id, ask)
      {:error, _} -> {:ok, Repo.get!(Ask, job_id), false}
    end
  end

  # SQLite reports an ignored insert as success with no way to tell; read
  # the row back and compare.
  defp existing_or_new(job_id, ask) do
    stored = Repo.get!(Ask, job_id)
    {:ok, stored, stored.inserted_at == ask.inserted_at and stored.started_by == ask.started_by}
  end

  defp who(%{"principal" => p}) when is_binary(p) and p != "", do: p
  defp who(%{"access" => access}), do: access
  defp who(_caller), do: "unknown"

  # asked_by tags first and each tag shortened, so clipping never drops who
  # asked.
  defp ask_summary(name, ask) do
    {asked_by, rest} = Enum.split_with(ask.tags, &String.starts_with?(&1, "asked_by:"))
    # Redacted before the cut, so a credentialed URL cannot lose its "@"
    # and keep the credential.
    tags = Enum.map(asked_by ++ rest, &(&1 |> Fio.Activity.redact() |> String.slice(0, 80)))
    tags = if tags == [], do: "", else: " (" <> Enum.join(tags, ", ") <> ")"
    clip("#{ask.started_by} asked owner #{name}: job #{ask.job_id}#{tags}")
  end

  # Activity keeps summaries to 500 characters.
  defp clip(text) when byte_size(text) <= 500, do: text
  defp clip(text), do: String.slice(text, 0, 497) <> "..."

  defp changed(owner, kind, summary, _caller) do
    Fio.Activity.append(%{
      "facility" => "owners",
      "kind" => kind,
      "subject" => Fio.Node.id("owner", owner.name),
      "summary" => clip(summary)
    })

    broadcast(%{"kind" => kind, "owner" => owner.name})
  end

  defp broadcast(change), do: Phoenix.PubSub.broadcast(Fio.PubSub, topic(), {:owners, change})

  defp describe(changeset) do
    changeset
    |> Ecto.Changeset.traverse_errors(fn {msg, opts} ->
      Enum.reduce(opts, msg, fn {k, v}, acc -> String.replace(acc, "%{#{k}}", to_string(v)) end)
    end)
    |> Enum.map_join("; ", fn {field, msgs} -> "#{field} #{Enum.join(msgs, ", ")}" end)
  end
end
