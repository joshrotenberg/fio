defmodule Fio.Policy do
  @moduledoc """
  The Policy facility: every standing rule in one place. See "Policy" and
  "Minimal Policy (stage two, S1)" in `docs/fio2/design.md`.

  Record: Rule `{id, scope: node | owner, scope_id, kind: instruction |
  mechanical, hook, text | effect, enabled, source, revision}`.

  One rule set by default: the node scope holds it, and a rule for an owner
  is a recorded override (its `source` says who set it and why). Two built-in
  rules exist from first use and can be edited like any other:

    * `instructions` (instruction, `agent_start`): the node's working rules.
      The brief a session opens with is the repository's AGENTS.md (else
      CLAUDE.md), as project facts, followed by these rules and any owner
      override, which win where they conflict.
    * `provider` (mechanical, `task_start`): which persona, and so which
      provider, runs a task. Ordinary tasks alternate backends; a review
      (tag `review_of:<task id>`) uses a backend other than the reviewed
      task's. With one backend both fall back to it, and a review still runs
      in a fresh session, since every task has its own agent.

  Personas for each role come from `config :fio, Fio.Policy, personas:`;
  provider names appear only there and in the personas themselves.
  """

  use Fio.Facility,
    name: "policy",
    description: "Every standing rule in one place: instructions and mechanical rules.",
    errors: [:not_found, :unavailable]

  import Ecto.Query, only: [from: 2]

  alias Fio.Policy.{Decision, Rule}
  alias Fio.Repo

  @admin [:admin]
  @read [:admin, :scoped]
  @rule_name ~r/\A[a-z][a-z0-9-]{0,47}\z/
  @effect_values ~w(alternate other_than_reviewed)
  @roles ~w(ordinary review)
  @admin_caller %{"access" => "admin", "principal" => ""}
  @max_repo_file 64 * 1024

  @rule %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "scope" => %{"type" => "string", "enum" => Rule.scopes()},
      "scope_id" => %{"type" => ["string", "null"]},
      "kind" => %{"type" => "string", "enum" => Rule.kinds()},
      "hook" => %{"type" => "string", "enum" => Rule.hooks()},
      "text" => %{"type" => ["string", "null"]},
      "effect" => %{"type" => ["object", "null"]},
      "enabled" => %{"type" => "boolean"},
      "source" => %{"type" => "string"},
      "revision" => %{"type" => "integer"},
      "override" => %{"type" => "boolean"},
      "at" => %{"type" => ["string", "null"]}
    },
    "required" => ~w(id scope scope_id kind hook enabled source revision override)
  }
  @rule_payload %{"type" => "object", "properties" => %{"rule" => @rule}, "required" => ["rule"]}
  @decision %{
    "type" => "object",
    "properties" => %{
      "subject" => %{"type" => ["string", "null"]},
      "hook" => %{"type" => "string"},
      "role" => %{"type" => "string"},
      "rule" => %{"type" => ["string", "null"]},
      "persona" => %{"type" => "string"},
      "provider" => %{"type" => ["string", "null"]},
      "reason" => %{"type" => "string"},
      "at" => %{"type" => ["string", "null"]}
    },
    "required" => ~w(hook role persona reason)
  }

  # ------------------------------------------------------------------ tools

  tool(:list,
    description:
      "Every rule, and where it came from. override is true for a rule outside the node " <>
        "scope; disabled rules only with include_disabled.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "hook" => %{"type" => "string", "enum" => Rule.hooks()},
      "owner" => %{"type" => "string", "description" => "Only the node rules and this owner's."},
      "include_disabled" => %{"type" => "boolean"}
    },
    output: %{
      "type" => "object",
      "properties" => %{"rules" => %{"type" => "array", "items" => @rule}},
      "required" => ["rules"]
    }
  )

  @doc "Every rule."
  @spec list(map()) :: Fio.Facility.result()
  def list(args) do
    ensure_builtins()

    rules =
      from(r in Rule, order_by: [r.scope, r.id])
      |> Repo.all()
      |> Enum.filter(fn r ->
        (args["include_disabled"] == true or r.enabled) and
          (is_nil(args["hook"]) or r.hook == args["hook"]) and
          (is_nil(args["owner"]) or r.scope == "node" or r.scope_id == args["owner"])
      end)

    {:ok, %{"rules" => Enum.map(rules, &Rule.to_data/1)}}
  end

  tool(:get,
    description: "One rule by id (<node>/rule/<name>) or name.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{"id" => %{"type" => "string"}},
      "required" => ["id"]
    },
    output: @rule_payload
  )

  @doc "One rule."
  @spec get(map()) :: Fio.Facility.result()
  def get(%{"id" => id}) do
    ensure_builtins()

    case Repo.get(Rule, rule_id(id)) do
      nil -> {:error, :not_found, "rule #{inspect(id)} not found"}
      rule -> {:ok, %{"rule" => Rule.to_data(rule)}}
    end
  end

  tool(:set,
    description:
      "Create or replace a rule. An instruction rule has text; a mechanical rule has an " <>
        "effect, for task_start {ordinary?, review?} each alternate, other_than_reviewed or " <>
        "persona:<name>. A rule for an owner is an override and source must say who set it " <>
        "and why.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{
        "name" => %{"type" => "string", "description" => "a-z, 0-9 and dashes."},
        "scope" => %{"type" => "string", "enum" => Rule.scopes()},
        "scope_id" => %{"type" => "string", "description" => "The owner's name, for scope owner."},
        "kind" => %{"type" => "string", "enum" => Rule.kinds()},
        "hook" => %{"type" => "string", "enum" => Rule.hooks()},
        "text" => %{"type" => "string"},
        "effect" => %{"type" => "object"},
        "source" => %{"type" => "string"}
      },
      "required" => ["name", "scope", "kind", "hook", "source"]
    },
    output: @rule_payload
  )

  @doc "Creates or replaces a rule."
  @spec set(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def set(%{"name" => name} = args, caller) do
    ensure_builtins()
    id = rule_id(name)

    args = short_owner(args)

    with :ok <- valid_name(name),
         :ok <- owner_exists(args),
         :ok <- valid_effect(args) do
      existing = Repo.get(Rule, id)
      base = existing || %Rule{id: id}
      attrs = Map.put(args, "enabled", true)
      changeset = Rule.changeset(base, attrs)

      changeset =
        if existing,
          do: Ecto.Changeset.put_change(changeset, :revision, existing.revision + 1),
          else: changeset

      case Repo.insert_or_update(changeset) do
        {:ok, rule} ->
          changed(rule, "rule_set", "#{who(caller)} set rule #{rule.id} (#{rule.source})")
          {:ok, %{"rule" => Rule.to_data(rule)}}

        {:error, changeset} ->
          {:error, :invalid_input, describe(changeset)}
      end
    end
  end

  tool(:disable,
    description: "Disable a rule. It stays listed with include_disabled; policy_set enables it.",
    access: @admin,
    input: %{
      "type" => "object",
      "properties" => %{"id" => %{"type" => "string"}, "source" => %{"type" => "string"}},
      "required" => ["id"]
    },
    output: @rule_payload
  )

  @doc "Disables a rule."
  @spec disable(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def disable(%{"id" => id}, caller) do
    ensure_builtins()

    case Repo.get(Rule, rule_id(id)) do
      nil ->
        {:error, :not_found, "rule #{inspect(id)} not found"}

      rule ->
        rule =
          rule
          |> Ecto.Changeset.change(
            enabled: false,
            revision: rule.revision + 1,
            updated_at: DateTime.utc_now()
          )
          |> Repo.update!()

        changed(rule, "rule_disabled", "#{who(caller)} disabled rule #{rule.id}")
        {:ok, %{"rule" => Rule.to_data(rule)}}
    end
  end

  tool(:check,
    description:
      "What applies at a hook, and why. task_start with task_id: the decision recorded " <>
        "when the task started. task_start without one: what would be decided now for owner " <>
        "and tags. agent_start: the rules and files that make up the brief.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{
        "hook" => %{"type" => "string", "enum" => ~w(agent_start task_start session_rotate)},
        "task_id" => %{"type" => "string"},
        "owner" => %{"type" => "string"},
        "tags" => %{"type" => "array", "items" => %{"type" => "string"}}
      },
      "required" => ["hook"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "hook" => %{"type" => "string"},
        "rules" => %{"type" => "array", "items" => @rule},
        "decision" => @decision,
        "layers" => %{"type" => "array", "items" => %{"type" => "object"}}
      },
      "required" => ["hook", "rules"]
    }
  )

  @doc "Explains what applies at a hook."
  @spec check(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def check(%{"hook" => "task_start"} = args, caller) do
    owner = owner_name(args["owner"])

    # A task is read as the caller may read it (tasks_get's restrictions).
    decision =
      case args["task_id"] do
        nil ->
          decide_task(%{"owner" => owner, "tags" => args["tags"] || []})

        id ->
          with {:ok, %{"task" => task}} <- Fio.Tasks.get(%{"task_id" => id}, caller),
               {:ok, decision} <- recorded(task["task_id"]),
               do: {:ok, Map.put(decision, "owner", task["owner"])}
      end

    with {:ok, decision} <- decision do
      {task_owner, decision} = Map.pop(decision, "owner")
      owner = owner || task_owner

      {:ok,
       %{
         "hook" => "task_start",
         "rules" => Enum.map(rules("task_start", owner), &Rule.to_data/1),
         "decision" => decision
       }}
    end
  end

  def check(%{"hook" => "session_rotate"} = args, _caller) do
    {:ok,
     %{
       "hook" => "session_rotate",
       "rules" => Enum.map(rules("session_rotate", args["owner"]), &Rule.to_data/1)
     }}
  end

  def check(%{"hook" => "agent_start"} = args, _caller) do
    with {:ok, brief} <- brief(%{"owner" => args["owner"]}) do
      {:ok,
       %{
         "hook" => "agent_start",
         "rules" => Enum.map(rules("agent_start", args["owner"]), &Rule.to_data/1),
         "layers" => brief["layers"]
       }}
    end
  end

  tool(:brief,
    description:
      "The instructions a session in a scope opens with: the repository's AGENTS.md or " <>
        "CLAUDE.md as project facts, then the node's rules and the owner's overrides.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{"owner" => %{"type" => "string", "description" => "Owner name; the node if absent."}},
    output: %{
      "type" => "object",
      "properties" => %{
        "text" => %{"type" => "string"},
        "layers" => %{"type" => "array", "items" => %{"type" => "object"}}
      },
      "required" => ["text", "layers"]
    }
  )

  @doc "The brief for a scope."
  @spec brief(map()) :: Fio.Facility.result()
  def brief(args) do
    owner = args["owner"]

    with {:ok, checkouts} <- checkouts(owner) do
      repo = repo_file(checkouts)
      rules = rules("agent_start", owner) |> Enum.filter(&(&1.kind == "instruction"))

      layers =
        Enum.reject(
          [
            repo &&
              %{"layer" => "repository", "source" => repo.path, "text" => repo.text},
            for(
              r <- rules,
              do: %{"layer" => r.scope, "source" => r.id, "text" => r.text}
            )
          ],
          &is_nil/1
        )
        |> List.flatten()

      {:ok, %{"text" => render(repo, rules), "layers" => layers}}
    end
  end

  # ----------------------------------------------------- hooks (Elixir API)

  @doc """
  The `session_rotate` hook: the instruction rules a rotated session opens
  with, after the brief, as text ("" when there are none).
  """
  @spec rotation_text(String.t() | nil) :: String.t()
  def rotation_text(owner) do
    rules("session_rotate", owner)
    |> Enum.filter(&(&1.kind == "instruction" and String.trim(&1.text || "") != ""))
    |> Enum.map_join("\n\n", fn r ->
      label = if r.scope == "node", do: "node", else: "owner override, #{r.source}"
      "## On rotation (#{label})\n\n" <> String.trim(r.text)
    end)
  end

  @doc """
  The `task_start` hook: the persona, and its provider, for a task with
  `owner` and `tags`, unless `persona` was given. Returns the decision as
  plain data; `record/2` keeps it once the task has an id.
  """
  @spec decide_task(map()) :: Fio.Facility.result()
  def decide_task(%{"persona" => persona} = args) when is_binary(persona) do
    case Fio.Agents.persona_backend(persona) do
      {:ok, backend} ->
        {:ok,
         %{
           "hook" => "task_start",
           "role" => role(args["tags"] || []),
           "rule" => nil,
           "persona" => persona,
           "provider" => backend,
           "reason" => "persona #{persona} was given by the caller; no rule chose it"
         }}

      error ->
        error
    end
  end

  def decide_task(args) do
    ensure_builtins()
    tags = args["tags"] || []
    role = role(tags)

    case provider_rule(args["owner"], role) do
      nil ->
        {:error, :unavailable, "no provider rule is enabled and no persona was given"}

      rule ->
        decide(role, rule, rule.effect[role] || default_effect(role), tags)
    end
  end

  @doc """
  Keeps a `task_start` decision for `policy_check`, before the task starts:
  `subject` is the start's own key (the hash of its report key), and `bind/2`
  adds the task id once the task exists.
  """
  @spec record(String.t(), map()) :: :ok
  def record(subject, decision) do
    Repo.insert!(
      %Decision{
        subject: subject,
        hook: decision["hook"],
        role: decision["role"],
        rule: decision["rule"],
        persona: decision["persona"],
        provider: decision["provider"],
        reason: decision["reason"],
        inserted_at: DateTime.utc_now()
      },
      on_conflict: {:replace, [:role, :rule, :persona, :provider, :reason, :inserted_at]},
      conflict_target: :subject
    )

    :ok
  end

  @doc "Ties a recorded decision to the task it started."
  @spec bind(String.t(), String.t()) :: :ok
  def bind(subject, task_id) do
    from(d in Decision, where: d.subject == ^subject)
    |> Repo.update_all(set: [task_id: task_id])

    :ok
  end

  # ------------------------------------------------------------ deciding

  defp role(tags),
    do:
      if(Enum.any?(tags, &String.starts_with?(&1, "review_of:")), do: "review", else: "ordinary")

  defp default_effect("review"), do: "other_than_reviewed"
  defp default_effect(_ordinary), do: "alternate"

  defp decide(role, rule, "persona:" <> persona, _tags) do
    with {:ok, %{"provider" => backend}} <- decide_task(%{"persona" => persona}),
         :ok <- usable(backend, rule, persona) do
      {:ok,
       decision(
         role,
         rule,
         persona,
         backend,
         "rule #{rule.id} pins persona #{persona} (#{rule.source})"
       )}
    end
  end

  defp decide(role, rule, "alternate", _tags) do
    with {:ok, choices, failing} <- choices(role) do
      last = last_provider(role)
      {persona, backend} = pick(choices, last)

      reason =
        cond do
          length(Enum.uniq_by(choices, &elem(&1, 1))) < 2 ->
            "only one backend (#{backend}) is available, so tasks do not alternate"

          is_nil(last) ->
            "no earlier #{role} task: the first available backend (#{backend})"

          true ->
            "the last #{role} task ran on #{last}, so this one runs on #{backend}"
        end

      {:ok,
       decision(
         role,
         rule,
         persona,
         backend,
         "rule #{rule.id}: alternate; " <> reason <> skipped(failing)
       )}
    end
  end

  defp decide(role, rule, "other_than_reviewed", tags) do
    reviewed = Enum.find_value(tags, fn t -> with "review_of:" <> id <- t, do: id end)

    with {:ok, choices, failing} <- choices(role) do
      reviewed_provider = reviewed && reviewed_provider(reviewed)
      {persona, backend} = pick(choices, reviewed_provider)

      reason =
        cond do
          is_nil(reviewed_provider) ->
            "the reviewed task #{reviewed || "(none)"} is not known: the first available backend (#{backend})"

          backend == reviewed_provider ->
            "only #{backend} is available, the same as task #{reviewed}: the review runs in a " <>
              "fresh session"

          true ->
            "task #{reviewed} ran on #{reviewed_provider}, so its review runs on #{backend}"
        end

      {:ok,
       decision(
         role,
         rule,
         persona,
         backend,
         "rule #{rule.id}: other_than_reviewed; " <> reason <> skipped(failing)
       )}
    end
  end

  defp decide(_role, rule, effect, _tags),
    do: {:error, :invalid_input, "rule #{rule.id} has an unknown effect #{inspect(effect)}"}

  defp decision(role, rule, persona, backend, reason) do
    %{
      "hook" => "task_start",
      "role" => role,
      "rule" => rule.id,
      "persona" => persona,
      "provider" => backend,
      "reason" => reason
    }
  end

  # The role's personas whose backend is usable, in configured order, as
  # {persona, backend}, and the backends left out with why. Usable means
  # enabled here and not failing system_doctor's check (installed and signed
  # in); a backend with no check counts as usable.
  defp choices(role) do
    key = if role == "review", do: "review", else: "build"
    wanted = (config()[:personas] || %{})[key] || []
    {:ok, %{"personas" => all}} = Fio.Agents.persona_list(%{}, @admin_caller)
    failing = failing_backends()

    available =
      for p <- all,
          p["available"],
          not Map.has_key?(failing, p["backend"]),
          into: %{},
          do: {p["name"], p["backend"]}

    case for(name <- wanted, Map.has_key?(available, name), do: {name, available[name]}) do
      [] ->
        {:error, :unavailable, "no #{key} persona has a usable backend" <> skipped(failing)}

      choices ->
        {:ok, choices, failing}
    end
  end

  defp usable(backend, rule, persona) do
    case failing_backends() do
      %{^backend => why} ->
        {:error, :unavailable,
         "rule #{rule.id} pins persona #{persona}, but its backend #{backend} is not usable: #{why}"}

      _ ->
        :ok
    end
  end

  defp failing_backends do
    case Fio.System.cached(30_000) do
      {:ok, %{"checks" => checks}} ->
        for %{"name" => "backend:" <> name, "status" => "fail", "message" => message} <- checks,
            into: %{},
            do: {name, message}

      _ ->
        %{}
    end
  end

  defp skipped(failing) when map_size(failing) == 0, do: ""

  defp skipped(failing),
    do:
      " (left out: " <>
        Enum.map_join(Enum.sort(failing), "; ", fn {b, why} -> "#{b}: #{why}" end) <> ")"

  # The first choice on a backend other than `avoid`, else the first.
  defp pick(choices, avoid),
    do: Enum.find(choices, hd(choices), fn {_p, backend} -> backend != avoid end)

  defp last_provider(role) do
    from(d in Decision,
      where: d.hook == "task_start" and d.role == ^role,
      order_by: [desc: d.inserted_at],
      limit: 1,
      select: d.provider
    )
    |> Repo.one()
  end

  defp reviewed_provider(id) do
    case Fio.Tasks.get(%{"task_id" => id}, @admin_caller) do
      {:ok, %{"task" => %{"provider" => provider}}} -> provider
      _ -> nil
    end
  end

  defp recorded(task_id) do
    id = short_task_id(task_id)

    case Repo.get_by(Decision, task_id: id) do
      nil -> {:error, :not_found, "no task_start decision for #{task_id}"}
      d -> {:ok, Decision.to_data(d)}
    end
  end

  defp short_task_id(id) do
    case Fio.Node.parse_id(id) do
      {:ok, %{"kind" => "task", "local" => local}} -> local
      _ -> id
    end
  end

  # ------------------------------------------------------------- rules

  # Per role: an owner rule that sets this role wins, then a node rule that
  # sets it, then any node rule (with the role's default effect). An owner
  # override of one role leaves the other role to the node.
  defp provider_rule(owner, role) do
    mechanical = rules("task_start", owner) |> Enum.filter(&(&1.kind == "mechanical"))
    sets? = &Map.has_key?(&1.effect || %{}, role)

    Enum.find(mechanical, &(&1.scope == "owner" and sets?.(&1))) ||
      Enum.find(mechanical, &(&1.scope == "node" and sets?.(&1))) ||
      Enum.find(mechanical, &(&1.scope == "node"))
  end

  defp rules(hook, owner) do
    ensure_builtins()
    owner = owner_name(owner)

    from(r in Rule, where: r.hook == ^hook and r.enabled, order_by: [r.scope, r.id])
    |> Repo.all()
    |> Enum.filter(&(&1.scope == "node" or (owner && &1.scope_id == owner)))
  end

  @doc false
  # The built-in rules, created once; edits made through policy_set stay.
  def ensure_builtins do
    now = DateTime.utc_now()

    builtins = [
      %Rule{
        id: rule_id("instructions"),
        scope: "node",
        kind: "instruction",
        hook: "agent_start",
        text: config()[:instructions] || "",
        source: "built-in",
        updated_at: now
      },
      %Rule{
        id: rule_id("provider"),
        scope: "node",
        kind: "mechanical",
        hook: "task_start",
        effect: %{"ordinary" => "alternate", "review" => "other_than_reviewed"},
        source: "built-in",
        updated_at: now
      }
    ]

    ids = Enum.map(builtins, & &1.id)
    present = Repo.all(from(r in Rule, where: r.id in ^ids, select: r.id))

    for rule <- builtins,
        rule.id not in present,
        do: Repo.insert!(rule, on_conflict: :nothing, conflict_target: :id)

    :ok
  end

  defp rule_id(name_or_id) do
    case Fio.Node.parse_id(name_or_id) do
      {:ok, %{"kind" => "rule"}} -> name_or_id
      _ -> Fio.Node.id("rule", name_or_id)
    end
  end

  defp valid_name(name) do
    if Regex.match?(@rule_name, name),
      do: :ok,
      else: {:error, :invalid_input, "name must be a-z, 0-9 and dashes, starting with a letter"}
  end

  defp owner_exists(%{"scope" => "owner", "scope_id" => owner}) when is_binary(owner) do
    case Fio.Owners.get(%{"name" => owner}) do
      {:ok, _} -> :ok
      _ -> {:error, :invalid_input, "owner #{inspect(owner)} not found"}
    end
  end

  defp owner_exists(_args), do: :ok

  # A full owner id (<node>/owner/<name>) is stored as the name, which is
  # what lookups compare.
  defp short_owner(%{"scope_id" => id} = args) when is_binary(id) do
    case Fio.Node.parse_id(id) do
      {:ok, %{"kind" => "owner", "local" => name}} -> Map.put(args, "scope_id", name)
      _ -> args
    end
  end

  defp short_owner(args), do: args

  defp owner_name(nil), do: nil

  defp owner_name(id) do
    case Fio.Node.parse_id(id) do
      {:ok, %{"kind" => "owner", "local" => name}} -> name
      _ -> id
    end
  end

  defp valid_effect(%{"kind" => "mechanical", "effect" => effect}) when is_map(effect) do
    bad =
      Enum.reject(effect, fn {role, value} ->
        role in @roles and is_binary(value) and
          (value in @effect_values or String.starts_with?(value, "persona:"))
      end)

    if bad == [],
      do: :ok,
      else:
        {:error, :invalid_input,
         "effect keys are ordinary and review; values alternate, other_than_reviewed or " <>
           "persona:<name>"}
  end

  defp valid_effect(_args), do: :ok

  # ------------------------------------------------------------- brief

  defp checkouts(nil), do: {:ok, []}

  defp checkouts(owner) do
    case Fio.Owners.get(%{"name" => owner}) do
      {:ok, %{"owner" => %{"checkouts" => checkouts}}} -> {:ok, checkouts}
      error -> error
    end
  end

  # Read as input, never written. A checkout counts only as its real path
  # (symlinks resolved) and only if it is a git working copy (it has a .git
  # entry), so a checkout path that points elsewhere cannot pull in any file
  # named AGENTS.md.
  defp repo_file(checkouts) do
    for dir <- checkouts, file <- ~w(AGENTS.md CLAUDE.md), reduce: nil do
      nil -> with {:ok, real} <- do_working_copy(dir), do: read_file(Path.join(real, file))
      found -> found
    end
  end

  @doc false
  # The real path of a checkout that is a git working copy, or nil. Tasks
  # use it to place a task's worktree.
  def working_copy(dir), do: do_working_copy(dir)

  defp do_working_copy(dir) do
    with {:ok, real} <- real_path(Path.absname(expand_home(dir))),
         {:ok, %File.Stat{type: :directory}} <- File.lstat(real),
         true <- git_dir?(real) do
      {:ok, real}
    else
      _ -> nil
    end
  end

  # "~" is the node user's home; everything else keeps its ".." for the
  # resolver (Path.expand would collapse it before links resolve).
  defp expand_home("~"), do: System.user_home!()
  defp expand_home("~/" <> rest), do: Path.join(System.user_home!(), rest)
  defp expand_home(dir), do: dir

  # A .git directory with a regular HEAD file that names a ref or a commit,
  # or a .git file that points to one (a linked worktree). Neither may be a
  # symlink.
  defp git_dir?(dir) do
    git = Path.join(dir, ".git")

    case File.lstat(git) do
      {:ok, %File.Stat{type: :directory}} -> head?(Path.join(git, "HEAD"))
      {:ok, %File.Stat{type: :regular, size: size}} when size < 4096 -> gitdir_file?(git)
      _ -> false
    end
  end

  defp head?(path) do
    with {:ok, %File.Stat{type: :regular, size: size}} when size < 4096 <- File.lstat(path),
         {:ok, text} <- File.read(path) do
      text =~ ~r/\A(ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*\z/
    else
      _ -> false
    end
  end

  defp gitdir_file?(path) do
    case File.read(path) do
      {:ok, "gitdir: " <> _} -> true
      _ -> false
    end
  end

  # The path with every symlink resolved, component by component. ".." is
  # taken after the links before it are resolved, as the kernel does.
  @doc false
  def real_path(path), do: resolve(Path.split(Path.absname(path)), "/", 0)

  defp resolve(_parts, _at, hops) when hops > 40, do: :error
  defp resolve([], at, _hops), do: {:ok, at}
  defp resolve(["/" | rest], _at, hops), do: resolve(rest, "/", hops)
  defp resolve(["." | rest], at, hops), do: resolve(rest, at, hops)
  defp resolve([".." | rest], at, hops), do: resolve(rest, Path.dirname(at), hops)

  defp resolve([part | rest], at, hops) do
    next = Path.join(at, part)

    case :file.read_link_all(String.to_charlist(next)) do
      {:ok, target} ->
        target = List.to_string(target)

        # A relative target is relative to the directory holding the link.
        if Path.type(target) == :absolute,
          do: resolve(Path.split(target) ++ rest, "/", hops + 1),
          else: resolve(Path.split(target) ++ rest, at, hops + 1)

      {:error, _} ->
        resolve(rest, next, hops)
    end
  end

  # Only a regular file, never a symlink, and not over @max_repo_file bytes:
  # the brief goes to scoped callers and into prompts. The opened file must
  # be the one the lstat saw (same device and inode), so a swap between the
  # two cannot substitute another file.
  defp read_file(path) do
    with {:ok, %File.Stat{type: :regular, size: size} = stat} when size <= @max_repo_file <-
           File.lstat(path, time: :posix),
         {:ok, text} <- read_at_most(path, stat) do
      %{path: path, text: text}
    else
      _ -> nil
    end
  end

  # Reads no more than the limit, and refuses what is not UTF-8 text.
  defp read_at_most(path, stat) do
    with {:ok, fd} <- :file.open(String.to_charlist(path), [:read, :raw, :binary]) do
      try do
        with {:ok, info} <- :file.read_file_info(fd, [{:time, :posix}]),
             true <- same_file?(info, stat) do
          check_text(:file.read(fd, @max_repo_file + 1))
        else
          _ -> :swapped
        end
      after
        :file.close(fd)
      end
    end
  end

  # The descriptor's file_info against the lstat: type, size, device and
  # inode, and the modification and change times. Erlang truncates inodes
  # to 32 bits on some systems, so the inode alone could match another file.
  # In the file_info tuple: size 1, type 2, mtime 5, ctime 6, major 9,
  # minor 10, inode 11.
  defp same_file?(info, %File.Stat{} = st),
    do:
      elem(info, 2) == :regular and elem(info, 1) == st.size and elem(info, 5) == st.mtime and
        elem(info, 6) == st.ctime and elem(info, 9) == st.major_device and
        elem(info, 10) == st.minor_device and elem(info, 11) == st.inode

  defp check_text(:eof), do: {:ok, ""}
  defp check_text({:ok, data}) when byte_size(data) > @max_repo_file, do: :too_large

  defp check_text({:ok, data}),
    do: if(String.valid?(data), do: {:ok, data}, else: :not_text)

  defp check_text(_error), do: :unreadable

  defp render(repo, rules) do
    facts =
      if repo,
        do: ["## Project facts (from #{Path.basename(repo.path)})\n\n" <> String.trim(repo.text)],
        else: []

    working =
      for r <- rules, String.trim(r.text || "") != "" do
        label = if r.scope == "node", do: "node", else: "owner override, #{r.source}"
        "## Working rules (#{label})\n\n" <> String.trim(r.text)
      end

    header =
      if working == [],
        do: [],
        else: ["Where the project facts and the working rules conflict, the working rules win."]

    Enum.join(facts ++ working ++ header, "\n\n")
  end

  # ------------------------------------------------------------- helpers

  defp config, do: Application.get_env(:fio, __MODULE__, [])

  defp who(%{"principal" => p}) when is_binary(p) and p != "", do: p
  defp who(%{"access" => access}), do: access
  defp who(_caller), do: "unknown"

  defp changed(rule, kind, summary) do
    Fio.Activity.append(%{
      "facility" => "policy",
      "kind" => kind,
      "subject" => rule.id,
      "summary" => String.slice(summary, 0, 500)
    })

    Phoenix.PubSub.broadcast(Fio.PubSub, "policy", {:policy, %{"kind" => kind, "id" => rule.id}})
  end

  defp describe(changeset) do
    changeset
    |> Ecto.Changeset.traverse_errors(fn {msg, opts} ->
      Enum.reduce(opts, msg, fn {k, v}, acc -> String.replace(acc, "%{#{k}}", to_string(v)) end)
    end)
    |> Enum.map_join("; ", fn {field, msgs} -> "#{field} #{Enum.join(msgs, ", ")}" end)
  end
end
