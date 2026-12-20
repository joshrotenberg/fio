defmodule Fio.Context do
  @moduledoc """
  The Context facility: what owners and tasks know and decided, shared
  instead of re-told (design.md, Context).

  Entries live in scopes: `node` (read by all, written by admins), `owner`
  (an owner's own) and `task` (a task's own; its owner reads it). Admins
  reach every scope. A scoped or runner caller is identified by its
  session's context key (`Fio.Context.Keys`), sent on its MCP connection:
  an owner session's key means `owner/<name>` and goes with the scoped
  token, a task's means `task/<id>` and goes with the runner token. Without
  a key such a call is refused.

  Every write is a row in the change feed, read with `context_changes`.
  """

  use Fio.Facility,
    name: "context",
    description: "Shared context: plans, decisions, findings, notes and facts by scope.",
    errors: [:not_found, :conflict, :resync_required, :unavailable]

  import Ecto.Query, only: [from: 2]

  alias Fio.Agents.Runtime
  alias Fio.Context.{Brief, Change, Entry, Feed, Keys, Mirror}
  alias Fio.Repo

  @scopes ~w(node owner task)
  @kinds ~w(plan decision finding note fact)
  @max_text 16_384
  @all [:admin, :scoped, :runner]

  @entry %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "scope" => %{"type" => "string", "enum" => @scopes},
      "scope_id" => %{"type" => ["string", "null"]},
      "kind" => %{"type" => "string", "enum" => @kinds},
      "text" => %{"type" => "string"},
      "author" => %{"type" => "string"},
      "revision" => %{"type" => "integer"},
      "handover" => %{"type" => "boolean"},
      "mirror" => %{
        "type" => ["object", "null"],
        "description" =>
          "The entry's file in the context repository: state (pending, committed, pushed, conflict), path, file_status, error. Null when it does not mirror."
      },
      "at" => %{"type" => "string"}
    },
    "required" => ~w(id scope scope_id kind text author revision at)
  }

  @scope_args %{
    "scope" => %{"type" => "string", "enum" => @scopes},
    "scope_id" => %{
      "type" => "string",
      "description" => "Owner name or task id. Owners and tasks default to their own."
    }
  }

  tool(:put,
    description:
      "Write an entry: without id a new one, with id a new revision of it (checked against " <>
        "revision when given). Owners write their own scope, tasks theirs, admins any. " <>
        "Text is at most 16 KiB.",
    access: @all,
    input: %{
      "type" => "object",
      "properties" =>
        Map.merge(@scope_args, %{
          "id" => %{"type" => "string"},
          "revision" => %{"type" => "integer", "minimum" => 1},
          "kind" => %{"type" => "string", "enum" => @kinds},
          "text" => %{"type" => "string", "minLength" => 1}
        }),
      "required" => ["kind", "text"]
    },
    output: %{"entry" => @entry}
  )

  @doc "Writes an entry."
  @spec put(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def put(args, caller) do
    with {:ok, who} <- identify(caller),
         :ok <- text_ok(args["text"]),
         :ok <- no_key(args["text"]),
         {:ok, scope, scope_id} <- target(args, who),
         :ok <- may_write(who, scope, scope_id),
         {:ok, parent} <- parent(scope, scope_id) do
      write(args, who, scope, scope_id, parent)
    end
  end

  tool(:get,
    description: "One entry by id, if the caller may read its scope.",
    access: @all,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{"id" => %{"type" => "string"}},
      "required" => ["id"]
    },
    output: %{"entry" => @entry}
  )

  @doc "Reads one entry."
  @spec get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def get(%{"id" => id}, caller) do
    with {:ok, who} <- identify(caller),
         %Entry{} = e <- Repo.get(Entry, local_id(id)),
         true <- readable?(who, e) do
      {:ok, %{"entry" => hd(present([e]))}}
    else
      {:error, _, _} = error -> error
      _ -> missing(id)
    end
  end

  tool(:list,
    description: "Entries the caller may read, newest first, by scope and kind.",
    access: @all,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" =>
        Map.merge(@scope_args, %{
          "kind" => %{"type" => "string", "enum" => @kinds},
          "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 200}
        })
    },
    output: %{"entries" => %{"type" => "array", "items" => @entry}}
  )

  @doc "Lists entries."
  @spec list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def list(args, caller) do
    with {:ok, who} <- identify(caller) do
      {:ok, %{"entries" => args |> query(who) |> Repo.all() |> present()}}
    end
  end

  tool(:search,
    description:
      "Entries the caller may read whose text contains query (plain text), newest first.",
    access: @all,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" =>
        Map.merge(@scope_args, %{
          "query" => %{"type" => "string", "minLength" => 1, "maxLength" => 200},
          "kind" => %{"type" => "string", "enum" => @kinds},
          "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 200}
        }),
      "required" => ["query"]
    },
    output: %{"entries" => %{"type" => "array", "items" => @entry}}
  )

  @doc "Searches entries."
  @spec search(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def search(%{"query" => text} = args, caller) do
    with {:ok, who} <- identify(caller) do
      pattern = "%" <> String.replace(text, ~r/([\\%_])/, "\\\\\\1") <> "%"

      entries =
        from(e in query(args, who), where: fragment("? LIKE ? ESCAPE '\\'", e.text, ^pattern))
        |> Repo.all()
        |> present()

      {:ok, %{"entries" => entries}}
    end
  end

  tool(:brief,
    description:
      "The pack an agent is handed when it starts work in a scope: node entries, then the " <>
        "owner's, then the task's, newest first within a size cap; a cut is announced.",
    access: @all,
    annotations: %{"readOnlyHint" => true},
    input: %{"type" => "object", "properties" => @scope_args},
    output: %{
      "text" => %{"type" => "string"},
      "entries" => %{"type" => "integer"},
      "cut" => %{"type" => "integer"}
    }
  )

  @doc "Computes a brief."
  @spec brief(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def brief(args, caller) do
    with {:ok, who} <- identify(caller),
         {:ok, scope, scope_id} <- target(Map.put_new(args, "scope", own_scope(who)), who),
         {:ok, layers} <- layers(scope, scope_id),
         :ok <- may_brief(who, layers) do
      {:ok, Brief.build(layers, brief_cap())}
    end
  end

  tool(:changes,
    description:
      "Without cursor: the entries the caller may read and a cursor. With it: the changes " <>
        "after it, in order, each once. A cursor older than retention is resync_required.",
    access: @all,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{
        "cursor" => %{"type" => "string"},
        "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 500}
      }
    },
    output: %{
      "cursor" => %{"type" => "string"},
      "snapshot" => %{"type" => "array", "items" => @entry},
      "changes" => %{"type" => "array"}
    }
  )

  @doc "Reads the change feed."
  @spec changes(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def changes(args, caller) do
    with {:ok, who} <- identify(caller) do
      Feed.read(args, &readable?(who, &1), fn -> query(%{"limit" => 1000}, who) end, &present/1)
    end
  end

  # ------------------------------------------------------------- identity

  # :admin, {"owner", name} or {"task", id}.
  defp identify(%{"access" => "admin"}), do: {:ok, :admin}

  defp identify(%{"access" => access, "principal" => p})
       when access in ["scoped", "runner"] and is_binary(p) and p not in ["", access],
       do: {:error, :forbidden, "named principals cannot use context yet"}

  defp identify(%{"access" => access} = caller) when access in ["scoped", "runner"] do
    case {access, Keys.resolve(caller["context_key_hash"])} do
      {"scoped", {"owner", _} = who} ->
        {:ok, who}

      {"runner", {"task", t}} ->
        task_identity(t)

      {_, nil} ->
        {:error, :forbidden,
         "a context key is required: this session has none, or it was replaced"}

      _ ->
        {:error, :forbidden, "this context key does not go with this token"}
    end
  end

  defp identify(_caller), do: {:error, :forbidden, "not allowed"}

  # A task caller carries its owner ("leader" when none), read once.
  defp task_identity(t) do
    case task_owner(t) do
      {:ok, owner} -> {:ok, {"task", t, owner}}
      :error -> {:error, :forbidden, "the task of this context key is gone"}
    end
  end

  defp who_string(:admin), do: "admin"
  defp who_string({scope, id}), do: "#{scope}/#{id}"
  defp who_string({"task", id, _owner}), do: "task/#{id}"

  defp own_scope(:admin), do: "node"
  defp own_scope({scope, _}), do: scope
  defp own_scope({"task", _, _}), do: "task"

  # The scope and id a call names, defaulting to the caller's own.
  defp target(args, who) do
    scope = args["scope"] || own_scope(who)
    scope_id = args["scope_id"]

    case {scope, scope_id, who} do
      {"node", _, _} -> {:ok, "node", nil}
      {"owner", nil, {"owner", own}} -> {:ok, "owner", own}
      {"task", nil, {"task", own, _}} -> {:ok, "task", own}
      {_, nil, _} -> {:error, :invalid_input, "scope_id is required for #{scope} scope"}
      {s, id, _} -> {:ok, s, id}
    end
  end

  defp may_write(:admin, _scope, _id), do: :ok
  defp may_write({"owner", id}, "owner", id), do: :ok
  defp may_write({"task", id, _}, "task", id), do: :ok

  defp may_write(who, scope, id),
    do: {:error, :forbidden, "#{who_string(who)} cannot write #{scope}#{if id, do: "/" <> id}"}

  defp readable?(:admin, _e), do: true
  defp readable?(_who, %Entry{scope: "node"}), do: true
  defp readable?({"owner", o}, %Entry{scope: "owner", scope_id: o}), do: true
  defp readable?({"owner", o}, %Entry{scope: "task", parent: o}), do: true
  defp readable?({"task", t, _}, %Entry{scope: "task", scope_id: t}), do: true
  # A handover note is for the owner's next session, never its tasks.
  defp readable?({"task", _, _}, %Entry{handover: true}), do: false
  defp readable?({"task", _, o}, %Entry{scope: "owner", scope_id: o}), do: true

  defp readable?(_who, _e), do: false

  # ------------------------------------------------------------- storage

  defp write(%{"id" => id} = args, who, scope, scope_id, _parent) do
    transaction(fn ->
      case Repo.get(Entry, local_id(id)) do
        nil ->
          Repo.rollback({:not_found, "no entry #{id}"})

        %Entry{scope: ^scope, scope_id: ^scope_id} = e ->
          revise(e, args, who)

        _ ->
          Repo.rollback({:conflict, "entry #{id} is in another scope"})
      end
    end)
    |> written()
  end

  defp write(args, who, scope, scope_id, parent) do
    now = DateTime.utc_now()

    transaction(fn ->
      %Entry{
        id: "ctx_" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower),
        scope: scope,
        scope_id: scope_id,
        parent: parent,
        kind: args["kind"],
        text: args["text"],
        author: who_string(who),
        revision: 1,
        inserted_at: now,
        updated_at: now
      }
      |> Repo.insert!()
      |> changed()
    end)
    |> written()
  end

  # The update applies only if the entry is still at the revision read, so
  # two writers racing on one revision get a conflict, not a lost write.
  defp revise(e, args, who) do
    expected = args["revision"] || e.revision
    now = DateTime.utc_now()
    author = who_string(who)

    {count, _} =
      from(x in Entry, where: x.id == ^e.id and x.revision == ^expected)
      |> Repo.update_all(
        set: [
          kind: args["kind"],
          text: args["text"],
          author: author,
          revision: expected + 1,
          updated_at: now
        ]
      )

    if count == 1,
      do: changed(Repo.get!(Entry, e.id)),
      else:
        Repo.rollback(
          {:conflict, "entry #{Fio.Node.id("context", e.id)} is at revision #{e.revision}"}
        )
  end

  defp changed(%Entry{} = e) do
    Repo.insert!(%Change{
      entry_id: e.id,
      revision: e.revision,
      scope: e.scope,
      scope_id: e.scope_id,
      parent: e.parent,
      kind: e.kind,
      text: e.text,
      author: e.author,
      handover: e.handover,
      at: e.updated_at
    })

    Mirror.enqueue(e)
    e
  end

  @doc false
  # An edit made in the context repository, as the entry's next revision
  # (author "repository"). Runs inside the mirror's transaction.
  # Applies only if the entry is still at the revision read, so a newer
  # revision is never overwritten; :stale otherwise.
  @spec repository_revision(Entry.t(), String.t()) :: {:ok, Entry.t()} | :stale
  def repository_revision(%Entry{} = e, text) do
    {count, _} =
      from(x in Entry, where: x.id == ^e.id and x.revision == ^e.revision)
      |> Repo.update_all(
        set: [
          text: text,
          author: "repository",
          revision: e.revision + 1,
          updated_at: DateTime.utc_now()
        ]
      )

    if count == 1, do: {:ok, changed(Repo.get!(Entry, e.id))}, else: :stale
  end

  @doc false
  # The checks context_put makes on text, for text from elsewhere.
  @spec check_text(String.t()) :: :ok | {:error, :invalid_input, String.t()}
  def check_text(text) do
    with :ok <- text_ok(text), do: no_key(text)
  end

  # Entries as data, with their mirror state.
  defp present(entries) do
    rows = Mirror.rows(Enum.map(entries, & &1.id))
    Enum.map(entries, &Map.put(Entry.to_data(&1), "mirror", Mirror.Row.to_data(rows[&1.id])))
  end

  defp written({:ok, e}) do
    Feed.prune()

    Fio.Activity.append(%{
      "facility" => "context",
      "kind" => "entry_written",
      "subject" => Fio.Node.id("context", e.id),
      "summary" =>
        "#{e.author} wrote #{e.kind} #{e.id} (revision #{e.revision}) in #{scope_label(e)}"
    })

    {:ok, %{"entry" => hd(present([e]))}}
  end

  defp written({:error, {code, message}}), do: {:error, code, message}

  # A write that meets another one holding SQLite's lock is a conflict the
  # caller can retry, not an internal error.
  defp transaction(fun) do
    Repo.transaction(fun)
  rescue
    e in Exqlite.Error ->
      if Exception.message(e) =~ ~r/busy|locked/i,
        do: {:error, {:conflict, "the entry is being written by another caller; try again"}},
        else: reraise(e, __STACKTRACE__)
  end

  defp scope_label(%Entry{scope: "node"}), do: "node scope"
  defp scope_label(%Entry{scope: s, scope_id: id}), do: "#{s}/#{id}"

  defp query(args, who) do
    limit = min(args["limit"] || 50, 1000)

    q =
      from(e in Entry, order_by: [desc: e.updated_at, desc: e.id], limit: ^limit)
      |> visible(who)

    q = if args["kind"], do: from(e in q, where: e.kind == ^args["kind"]), else: q
    q = if args["scope"], do: from(e in q, where: e.scope == ^args["scope"]), else: q
    if args["scope_id"], do: from(e in q, where: e.scope_id == ^args["scope_id"]), else: q
  end

  defp visible(q, :admin), do: q

  defp visible(q, {"owner", o}),
    do:
      from(e in q,
        where:
          e.scope == "node" or (e.scope == "owner" and e.scope_id == ^o) or
            (e.scope == "task" and e.parent == ^o)
      )

  defp visible(q, {"task", t, owner}) do
    from(e in q,
      where:
        e.scope == "node" or (e.scope == "task" and e.scope_id == ^t) or
          (e.scope == "owner" and e.scope_id == ^owner and e.handover == false)
    )
  end

  # ------------------------------------------------------------- scopes

  # For task scope, the task's owner; owner scope must name an owner.
  defp parent("node", _), do: {:ok, nil}

  defp parent("owner", name) do
    case Fio.Owners.get(%{"name" => name}) do
      {:ok, _} -> {:ok, nil}
      _ -> {:error, :not_found, "no owner #{name}"}
    end
  end

  defp parent("task", id) do
    case task_owner(id) do
      {:ok, owner} -> {:ok, owner}
      :error -> {:error, :not_found, "no task #{id}"}
    end
  end

  defp task_owner(id) do
    case GenAgentServer.task_get(id, server: Runtime.server()) do
      {:ok, %{"owner" => owner}} -> {:ok, owner}
      _ -> :error
    end
  end

  # The layers of a brief: node, then the owner's, then the task's.
  defp layers("node", _), do: {:ok, [{"node", nil}]}
  defp layers("owner", name), do: {:ok, [{"node", nil}, {"owner", name}]}

  defp layers("task", id) do
    case task_owner(id) do
      {:ok, "leader"} -> {:ok, [{"node", nil}, {"task", id}]}
      {:ok, owner} -> {:ok, [{"node", nil}, {"owner", owner}, {"task", id}]}
      :error -> {:error, :not_found, "no task #{id}"}
    end
  end

  defp may_brief(:admin, _layers), do: :ok

  defp may_brief(who, layers) do
    {scope, id} = List.last(layers)

    if readable?(who, %Entry{scope: scope, scope_id: id, parent: parent_of(scope, id)}),
      do: :ok,
      else: {:error, :forbidden, "#{who_string(who)} cannot read #{scope}/#{id}"}
  end

  defp parent_of("task", id) do
    case task_owner(id) do
      {:ok, o} -> o
      _ -> nil
    end
  end

  defp parent_of(_, _), do: nil

  # An entry reaches briefs and other sessions: a context key in one would
  # hand it to them.
  defp no_key(text) do
    if Keys.key_in?(text),
      do: {:error, :invalid_input, "text contains a context key; entries must not carry keys"},
      else: :ok
  end

  defp text_ok(text) when byte_size(text) <= @max_text, do: :ok
  defp text_ok(_), do: {:error, :invalid_input, "text is longer than 16 KiB"}

  defp brief_cap, do: Application.get_env(:fio, __MODULE__, [])[:brief_bytes] || 12_000

  defp missing(id), do: {:error, :not_found, "no entry #{id}"}

  defp local_id(id) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(id) do
      {:ok, %{"node" => ^node, "kind" => "context", "local" => local}} -> local
      _ -> id
    end
  end

  @doc """
  The Context brief a task of `owner` (nil for the leader's) starts with:
  node entries, then the owner's, within the brief cap. Text, or "" when
  there is nothing. Computed from the database, so the same after a restart.
  """
  @spec start_brief(String.t() | nil) :: String.t()
  def start_brief(owner) do
    layers = if owner, do: [{"node", nil}, {"owner", owner}], else: [{"node", nil}]
    Brief.build(layers, brief_cap())["text"]
  end

  @doc """
  Writes an owner's handover note as a Context entry (kind note, owner
  scope, marked as a handover). Called inside the rotation's transaction,
  so it records no Activity of its own: the rotation's event covers it.
  """
  @spec write_handover(String.t(), String.t(), String.t()) :: Entry.t()
  def write_handover(owner, note, author) do
    now = DateTime.utc_now()

    %Entry{
      id: "ctx_" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower),
      scope: "owner",
      scope_id: owner,
      kind: "note",
      text: note,
      author: author,
      handover: true,
      revision: 1,
      inserted_at: now,
      updated_at: now
    }
    |> Repo.insert!()
    |> changed()
  end

  @doc false
  def count_in(scope, scope_id) do
    q = from(e in Entry, where: e.scope == ^scope and e.handover == false)
    q = if scope_id, do: from(e in q, where: e.scope_id == ^scope_id), else: q
    Repo.aggregate(q, :count)
  end

  @doc false
  # Briefs leave handover notes out: the owner's next session gets the
  # note on its own, and a task never does.
  def entries_in(scope, scope_id, limit) do
    q =
      from(e in Entry,
        where: e.scope == ^scope and e.handover == false,
        order_by: [desc: e.updated_at, desc: e.id],
        limit: ^limit
      )

    q = if scope_id, do: from(e in q, where: e.scope_id == ^scope_id), else: q
    Repo.all(q)
  end
end
