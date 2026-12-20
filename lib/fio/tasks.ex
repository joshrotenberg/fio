defmodule Fio.Tasks do
  @moduledoc """
  The Tasks facility: one-off work with a lifecycle. See "Tasks" in
  `docs/fio2/design.md`.

  Record: Task `{id, task_id, title, state, started_by, owner, persona,
  provider, agent, job, last_report, question, options, outputs, tags,
  priority, outcome, at}`.

  Built on gen_agent_server's tasks: each task keeps one named agent
  (`task-<hex>`), so it can stop on `needs_input` and resume on
  `tasks_message`, also across a restart. The agent carries fio's labels
  (`fio.kind` = `task`, `fio.parent` = the owner, or `leader`) and is
  connected to this node's MCP endpoint with the runner token, so its worker
  can report.

  A worker reports with `tasks_update` (or its alias `task_update`), naming
  its task and the report key gen_agent_server put in its first prompt.
  gen_agent_server checks the key (fio passes it through and keeps no copy),
  and only an admin may report without it. So a worker holding the shared
  runner token reports on its own task and no other.

  `provider` is the persona's backend when the task started. It is recorded
  and shown, and this facility never branches on it.

  Every write appends to Activity and is broadcast on `Fio.PubSub` (topic
  `tasks`) as `{:tasks, change}`.
  """

  use Fio.Facility,
    name: "tasks",
    description:
      "One-off work with a lifecycle: working, needs input, ready for review, stopped, " <>
        "done, dropped.",
    errors: [:not_found, :conflict, :closed, :invalid_options, :unavailable]

  alias Fio.Agents.Runtime
  alias Fio.Attention.Feeds
  alias Fio.Context.Keys
  alias Fio.Repo
  alias Fio.Tasks.Commit
  alias Fio.Tasks.Git
  alias Fio.Tasks.Meta

  @start_label "fio.start"
  @start [:admin, :scoped]
  @read [:admin, :scoped]
  @report [:admin, :scoped, :runner]
  @states ~w(not_started working needs_input ready_for_review stopped done dropped)
  @worker_states ~w(working needs_input ready_for_review stopped)

  @task_id %{
    "type" => "string",
    "description" => "The task id (task_<hex>), or fio's id for it (<node>/task/task_<hex>)."
  }
  @task %{
    "type" => "object",
    "properties" => %{
      "id" => %{"type" => "string"},
      "task_id" => %{"type" => "string"},
      "title" => %{"type" => "string"},
      "state" => %{"type" => "string", "enum" => @states},
      "started_by" => %{"type" => ["string", "null"]},
      "owner" => %{"type" => ["string", "null"]},
      "persona" => %{"type" => ["string", "null"]},
      "provider" => %{"type" => ["string", "null"]},
      "agent" => %{"type" => ["string", "null"]},
      "job" => %{"type" => ["string", "null"]},
      "last_report" => %{"type" => ["string", "null"]},
      "question" => %{"type" => ["string", "null"]},
      "options" => %{"type" => "array", "items" => %{"type" => "string"}},
      "outputs" => %{"type" => "array", "items" => %{"type" => "object"}},
      "tags" => %{"type" => "array", "items" => %{"type" => "string"}},
      "priority" => %{"type" => ["string", "null"]},
      "outcome" => %{"type" => ["string", "null"]},
      "at" => %{"type" => ["string", "null"]}
    },
    "required" => ~w(id task_id title state started_by owner tags priority at)
  }
  @task_payload %{
    "type" => "object",
    "properties" => %{"task" => @task},
    "required" => ["task"]
  }

  @report_input %{
    "type" => "object",
    "properties" => %{
      "task_id" => @task_id,
      "report_key" => %{
        "type" => "string",
        "description" => "The report key given in the task's prompt. Admins may leave it out."
      },
      "state" => %{"type" => "string", "enum" => @worker_states},
      "report" => %{"type" => "string", "maxLength" => 4096},
      "question" => %{"type" => "string", "maxLength" => 1024},
      "options" => %{
        "type" => "array",
        "items" => %{"type" => "string", "maxLength" => 200},
        "maxItems" => 8
      },
      "outputs" => %{
        "type" => "array",
        "maxItems" => 20,
        "items" => %{
          "type" => "object",
          "properties" => %{"label" => %{"type" => "string"}, "url" => %{"type" => "string"}},
          "required" => ["label", "url"]
        }
      }
    },
    "required" => ["task_id"]
  }

  @doc "The PubSub topic task changes are broadcast on."
  @spec topic() :: String.t()
  def topic, do: "tasks"

  @doc "Subscribes the calling process to `{:tasks, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Phoenix.PubSub.subscribe(Fio.PubSub, topic())

  tool(:start,
    description:
      "Start a task: a named agent running persona works on prompt and reports with " <>
        "tasks_update. owner is the owner it is for, if any. A review names the task it " <>
        "reviews with the tag review_of:<task id>.",
    access: @start,
    input: %{
      "type" => "object",
      "properties" => %{
        "title" => %{"type" => "string", "minLength" => 1, "maxLength" => 200},
        "prompt" => %{"type" => "string", "minLength" => 1},
        "persona" => %{
          "type" => "string",
          "description" =>
            "Persona the worker runs. Without one, Policy chooses it (policy_check explains)."
        },
        "owner" => %{"type" => "string", "description" => "Name of the owner it is for."},
        "tags" => %{
          "type" => "array",
          "items" => %{"type" => "string", "minLength" => 1, "maxLength" => 64},
          "maxItems" => 16
        },
        "priority" => %{"type" => "string", "enum" => ~w(normal important can_wait)},
        "idempotency_key" => %{
          "type" => "string",
          "description" => "A repeat with the same key and request returns the first task."
        }
      },
      "required" => ["title", "prompt"]
    },
    output: @task_payload
  )

  @doc "Starts a task."
  @spec start(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def start(args, caller) do
    key = start_key(args["idempotency_key"])

    with :ok <- shared(caller),
         {:ok, requested} <- owner_name(args["owner"]),
         {:ok, owner} <- starting_owner(requested, caller),
         :ok <- owner_exists(owner) do
      args = if owner, do: Map.put(args, "owner", owner), else: args
      start_or_replay(args, owner, key, request_hash(args), caller)
    end
  end

  # A scoped caller is an owner's session: its owner comes from its context
  # key, never from the request, so one owner cannot start a task under
  # another (and read that owner's Context through it). Admins name any.
  # An owner may be named by fio's full id for it (<node>/owner/<name>).
  defp owner_name(nil), do: {:ok, nil}

  defp owner_name(requested) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(requested) do
      {:ok, %{"node" => ^node, "kind" => "owner", "local" => name}} ->
        {:ok, name}

      {:ok, %{"kind" => "owner"}} ->
        {:error, :invalid_input, "owner #{requested} is on another node"}

      _ ->
        {:ok, requested}
    end
  end

  defp starting_owner(requested, %{"access" => "scoped"} = caller) do
    case Keys.resolve(caller["context_key_hash"]) do
      {"owner", ^requested} -> {:ok, requested}
      {"owner", own} when is_nil(requested) -> {:ok, own}
      {"owner", own} -> {:error, :forbidden, "owner #{own} cannot start tasks for #{requested}"}
      _ -> {:error, :forbidden, "a context key is required: start tasks from an owner's session"}
    end
  end

  defp starting_owner(requested, _caller), do: {:ok, requested}

  @doc false
  # The task a start became: its start row, else the agent carrying the
  # start's label (a worker can call before the start returns), which then
  # binds the row.
  @spec task_for_start(String.t()) :: String.t() | nil
  def task_for_start(start_hash) do
    case Repo.get(Meta, start_hash) do
      %Meta{task_id: id} when is_binary(id) -> id
      %Meta{} -> labelled(start_hash)
      nil -> nil
    end
  end

  defp labelled(start_hash) do
    case GenAgentServer.list_agents(
           labels: %{@start_label => start_hash},
           server: Runtime.server()
         ) do
      {:ok, [%{"name" => "task-" <> hex}]} -> bind(start_hash, "task_" <> hex).task_id
      [%{"name" => "task-" <> hex}] -> bind(start_hash, "task_" <> hex).task_id
      _ -> nil
    end
  end

  # A repeat of an idempotent start that already succeeded returns that task:
  # Policy's choice and the brief may differ by now. The same key with a
  # different request is refused.
  # The row is read under the lock, so two starts with one key cannot both
  # launch.
  defp start_or_replay(args, owner, key, request, caller) do
    serialized(fn ->
      case Repo.get(Meta, hash(key)) do
        %Meta{task_id: id} = meta when is_binary(id) -> replay(meta, request)
        _ -> launch(args, owner, key, request, caller)
      end
    end)
  end

  # One start at a time: Policy's alternation reads the last decision. Each
  # caller is its own requester, or :global would let them all in at once.
  defp serialized(fun),
    do: :global.trans({{Fio.Policy, :task_start}, self()}, fun, [node()])

  defp replay(%Meta{task_id: id, request_hash: first} = meta, request) do
    if first in [nil, request],
      do: existing(id, meta),
      else:
        {:error, :conflict,
         "idempotency_key was first used with a different request (task #{id})"}
  end

  defp existing(id, meta) do
    case GenAgentServer.task_get(id, server: Runtime.server()) do
      {:ok, task} -> {:ok, %{"task" => to_data(task, meta)}}
      error -> error(error)
    end
  end

  # Policy's task_start hook picks the persona (unless given), and the
  # agent_start brief opens the prompt.
  defp launch(args, owner, key, request, caller) do
    tags = args["tags"] || []
    hook = %{"persona" => args["persona"], "owner" => owner, "tags" => tags}

    with :ok <- no_owner_key(args["prompt"]),
         {:ok, decision} <- Fio.Policy.decide_task(hook),
         persona = decision["persona"],
         pending = pending(key, request, caller),
         {:ok, brief} <- start_brief(pending, owner),
         # The task's own context key, bound to this start until the task
         # id is known (Fio.Context.Keys resolves either).
         context_key = Keys.issue("task", "start:" <> pending),
         {:ok, options} <- Fio.Agents.connection_options(persona, :runner, context_key) do
      # Recorded before the start, so a task never exists without it.
      :ok = Fio.Policy.record(pending, decision)

      with {:ok, workspace} <- workspace(owner, pending) do
        start_task(args, %{
          owner: owner,
          key: key,
          tags: tags,
          decision: decision,
          options: options,
          brief: brief,
          pending: pending,
          workspace: workspace
        })
      end
    end
  end

  defp start_task(args, ctx) do
    %{owner: owner, tags: tags, decision: decision, brief: brief, pending: pending} =
      ctx

    persona = decision["persona"]
    workspace = ctx.workspace

    options =
      if workspace,
        do: Map.put(ctx.options, "working_dir", workspace.path),
        else: ctx.options

    opts =
      [
        persona: persona,
        owner: owner || "leader",
        tags: tags,
        priority: args["priority"] || "normal",
        provider: decision["provider"],
        labels: %{
          "fio.kind" => "task",
          "fio.parent" => owner || "leader",
          # Marks the task launched by this start (the start key's hash).
          @start_label => pending
        },
        options: options,
        idempotency_key: args["idempotency_key"],
        server: Runtime.server()
      ]
      |> Enum.reject(fn {_k, v} -> is_nil(v) end)

    # The report note first, so the job's prompt preview shows the task's
    # own instructions to report.
    prompt =
      workspace_note(workspace, persona) <> with_brief(brief, args["prompt"])

    case GenAgentServer.task_start(args["title"], prompt, opts) do
      {:ok, task} ->
        meta = bind(pending, task["id"])
        :ok = Fio.Policy.bind(pending, task["id"])
        changed(task, "task_started", "#{meta.started_by} started task #{task["id"]}")
        {:ok, %{"task" => to_data(task, meta)}}

      # The row stays: gen_agent_server may have kept the task even so,
      # and the task's label, not the error, says which row is whose.
      error ->
        error(error)
    end
  end

  # An owner hands a task only the task's own key, which fio issues.
  defp no_owner_key(prompt) do
    if Keys.owner_key_in?(prompt),
      do:
        {:error, :invalid_input, "the prompt carries an owner's context key; a task gets its own"},
      else: :ok
  end

  # A task for an owner with a checkout runs in its own worktree of the
  # first checkout, made at its HEAD under <data_dir>/tasks/worktrees/<owner>,
  # so workers never share or touch the checkout itself. An owner without
  # checkouts runs its tasks in the shared work directory; an owner whose
  # checkout is not a git working copy cannot start tasks. A start replayed
  # after a crash reuses the worktree, but only if it is still a worktree of
  # the same repository.
  defp workspace(nil, _pending), do: {:ok, nil}

  defp workspace(owner, pending) do
    case Fio.Owners.get(%{"name" => owner}) do
      {:ok, %{"owner" => %{"checkouts" => []}}} ->
        {:ok, nil}

      {:ok, %{"owner" => %{"name" => name, "checkouts" => [checkout | _], "subject" => subject}}} ->
        case Fio.Policy.working_copy(checkout) do
          {:ok, repo} ->
            worktree(repo, worktree_path(name, pending), subject)

          nil ->
            {:error, :unavailable,
             "owner #{name}'s checkout #{checkout} is not a git working copy, so its tasks " <>
               "have no worktree to run in"}
        end

      error ->
        error
    end
  end

  defp worktree_path(owner, start_hash),
    do:
      Path.join([
        Fio.Node.data_dir(),
        "tasks",
        "worktrees",
        owner,
        binary_part(start_hash, 0, 16)
      ])

  @doc false
  # Makes or reuses the worktree of `repo` at `path`. Public for tests.
  def worktree(repo, path, subject) do
    workspace = %{path: path, subject: subject}

    case File.lstat(path) do
      {:ok, %File.Stat{type: :directory}} ->
        if same_repo?(path, repo),
          do: {:ok, workspace},
          else: unavailable(repo, "#{path} exists and is not a worktree of it")

      {:ok, _} ->
        unavailable(repo, "#{path} exists and is not a directory")

      {:error, :enoent} ->
        with :ok <- own_top_level(repo),
             :ok <- mkdir(repo, Path.dirname(path)),
             {:ok, _} <- Git.run(repo, ["worktree", "add", "--detach", path, "HEAD"]) do
          {:ok, workspace}
        else
          {:error, out} when is_binary(out) -> unavailable(repo, out)
          error -> error
        end

      {:error, reason} ->
        unavailable(repo, "#{path}: #{:file.format_error(reason)}")
    end
  end

  defp mkdir(repo, dir) do
    case File.mkdir_p(dir) do
      :ok -> :ok
      {:error, reason} -> unavailable(repo, "#{dir}: #{:file.format_error(reason)}")
    end
  end

  # A path counts as this repository's worktree only if git lists it as
  # one, it is its own top level (not a subdirectory, and not a broken .git
  # that falls back to an ancestor), and it shares the repository's common
  # git dir. The checkout may itself be a linked worktree, whose .git is a
  # file, so the common dir is asked of git rather than assumed.
  defp same_repo?(path, repo) do
    real = real(path)

    with {:ok, top} <- Git.run(path, ["rev-parse", "--path-format=absolute", "--show-toplevel"]),
         {:ok, common} <-
           Git.run(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
         {:ok, repo_common} <-
           Git.run(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
         {:ok, list} <- Git.run(repo, ["worktree", "list", "--porcelain"]) do
      listed = for "worktree " <> p <- String.split(list, "\n"), do: real(p)

      real(String.trim(top)) == real and
        real(String.trim(common)) == real(String.trim(repo_common)) and
        real in listed
    else
      _ -> false
    end
  end

  # The checkout must be its own top level, so a partial .git inside
  # another repository cannot make git use the ancestor instead.
  defp own_top_level(repo) do
    case Git.run(repo, ["rev-parse", "--path-format=absolute", "--show-toplevel"]) do
      {:ok, top} ->
        if real(String.trim(top)) == real(repo),
          do: :ok,
          else: unavailable(repo, "it is not the top level of its git repository")

      {:error, out} ->
        unavailable(repo, out)
    end
  end

  defp real(path) do
    case Fio.Policy.real_path(path) do
      {:ok, real} -> real
      _ -> path
    end
  end

  defp unavailable(repo, why),
    do: {:error, :unavailable, "could not make a task worktree of #{repo}: #{String.trim(why)}"}

  # A worker whose persona cannot commit (Codex keeps .git read-only under
  # workspace_write) gets its worktree committed by fio when its report asks
  # for ready_for_review. Which personas: `config :fio, Fio.Tasks,
  # commit_for:`. The worktree to commit, or nil.
  defp commit_target("ready_for_review", id) do
    with {:ok, %{"persona" => persona, "owner" => owner} = task} <-
           GenAgentServer.task_get(id, server: Runtime.server()),
         true <- persona in commit_personas(),
         true <- is_binary(owner) and owner != "leader",
         %Meta{} = meta <- bound_meta(task),
         path = worktree_path(owner, meta.start_key_hash),
         true <- File.dir?(path) do
      path
    else
      _ -> nil
    end
  end

  defp commit_target(_requested, _id), do: nil

  # The report's other fields go first, which also checks the worker's key;
  # then fio commits; ready_for_review is published only once the commit is
  # in. A failed commit puts the task back to working (or needs_input) with
  # the reason, and the report call gets the error.
  defp commit_then_report(id, opts, path) do
    first = Keyword.delete(opts, :state)

    first =
      if Keyword.has_key?(first, :report),
        do: first,
        else: Keyword.put(first, :report, "fio is committing the worker's changes")

    with {:ok, task} <- task_update(id, first),
         :ok <- committed(task, Commit.commit(path, task)),
         {:ok, task} <- task_update(id, opts) do
      reported(task)
    end
  end

  defp task_update(id, opts) do
    case GenAgentServer.task_update(id, opts) do
      {:ok, task} -> {:ok, task}
      error -> error(error)
    end
  end

  defp committed(task, {:ok, :nothing}) do
    append(
      task["id"],
      "task_commit_skipped",
      "task #{task["id"]} reported with no changes to commit"
    )

    :ok
  end

  defp committed(task, {:ok, %{branch: branch, sha: sha}}) do
    changed(
      task,
      "task_committed",
      "fio committed task #{task["id"]}'s changes as #{sha} on #{branch}"
    )

    :ok
  end

  defp committed(task, {:error, why}) do
    id = task["id"]
    # git's text can carry a remote URL with credentials.
    why = Fio.Activity.redact(why)
    append(id, "task_commit_failed", "fio could not commit task #{id}: #{why}")
    report = "fio could not commit the changes: #{why}"

    # Back to working while the worker's turn runs (it is reporting from it);
    # needs_input once that turn has ended, so the task waits for an answer.
    back =
      with {:error, _} <- reopen(id, state: "working", report: report) do
        reopen(id,
          state: "needs_input",
          report: report,
          question: "fio could not commit the worker's changes: #{why}. Fix and report again?"
        )
      end

    with {:ok, task} <- back do
      changed(task, "task_reported", "task #{id} is back to #{task["state"]}")
      Feeds.commit_failed(task, why)
    end

    {:error, :unavailable, "the report was not taken: #{report}"}
  end

  defp reopen(id, opts),
    do: GenAgentServer.task_update(id, Keyword.put(opts, :server, Runtime.server()))

  defp commit_personas, do: Application.get_env(:fio, Fio.Tasks, [])[:commit_for] || []

  defp workspace_note(nil, _persona), do: ""

  defp workspace_note(%{path: path, subject: subject}, persona) do
    if persona in commit_personas(),
      do:
        "[fio: your working directory #{path} is a git worktree of #{subject}. Your sandbox " <>
          "cannot write to git, so do not run git commands that change it: edit files only, and " <>
          "fio commits your changes on a branch when you report ready_for_review.]\n\n",
      else: workspace_note(path, subject)
  end

  defp workspace_note(path, subject) when is_binary(path),
    do:
      "[fio: your working directory #{path} is a git worktree of #{subject}, detached at " <>
        "its checkout's HEAD. Work and commit there on a branch of your own; it is yours alone.]\n\n"

  defp request_hash(args) do
    args
    |> Map.take(~w(title prompt persona owner tags priority))
    |> Enum.sort()
    |> :erlang.term_to_binary()
    |> then(&:crypto.hash(:sha256, &1))
    |> Base.encode16(case: :lower)
  end

  # The Policy brief, then what the node and the owner know (Context), so
  # the owner does not restate it in the prompt.
  # Rendered once per start key and kept with its row, so a retry sends the
  # same prompt (and gen_agent_server's idempotency hash stays the same).
  defp start_brief(pending, owner) do
    case Repo.get!(Meta, pending) do
      %Meta{brief: brief} when is_binary(brief) ->
        {:ok, brief}

      meta ->
        with {:ok, %{"text" => policy}} <- Fio.Policy.brief(%{"owner" => owner}) do
          brief = join_briefs(policy, Fio.Context.start_brief(owner))
          meta |> Ecto.Changeset.change(brief: brief) |> Repo.update!()
          {:ok, brief}
        end
    end
  end

  defp join_briefs(policy, ""), do: policy
  defp join_briefs("", context), do: "## What is known\n\n" <> context
  defp join_briefs(policy, context), do: policy <> "\n\n## What is known\n\n" <> context

  defp with_brief("", prompt), do: prompt
  defp with_brief(brief, prompt), do: brief <> "\n\n## The task\n\n" <> prompt

  tool(:get,
    description: "One task with its latest state, report, question and outputs.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "type" => "object",
      "properties" => %{"task_id" => @task_id},
      "required" => ["task_id"]
    },
    output: @task_payload
  )

  @doc "One task."
  @spec get(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def get(%{"task_id" => id}, caller) do
    id = short_id(id)

    with :ok <- shared(caller) do
      case GenAgentServer.task_get(id, server: Runtime.server()) do
        {:ok, task} -> {:ok, %{"task" => to_data(task, meta(id))}}
        error -> error(error)
      end
    end
  end

  tool(:list,
    description:
      "Tasks, most recently changed first. state needs_input lists the tasks waiting for " <>
        "an answer.",
    access: @read,
    annotations: %{"readOnlyHint" => true},
    input: %{
      "state" => %{"type" => "string", "enum" => @states},
      "owner" => %{"type" => "string"},
      "tag" => %{"type" => "string"},
      "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 200}
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "tasks" => %{
          "type" => "array",
          "items" => %{
            "type" => "object",
            "properties" => %{
              "id" => %{"type" => "string"},
              "task_id" => %{"type" => "string"},
              "title" => %{"type" => "string"},
              "state" => %{"type" => "string"},
              "started_by" => %{"type" => ["string", "null"]},
              "owner" => %{"type" => ["string", "null"]},
              "tags" => %{"type" => "array", "items" => %{"type" => "string"}},
              "priority" => %{"type" => ["string", "null"]},
              "at" => %{"type" => ["string", "null"]}
            },
            "required" => ~w(id task_id title state started_by owner tags priority at)
          }
        }
      },
      "required" => ["tasks"]
    }
  )

  @doc "Tasks, newest change first."
  @spec list(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def list(args, caller) do
    with :ok <- shared(caller), do: do_list(args)
  end

  defp do_list(args) do
    opts =
      [
        state: args["state"],
        owner: args["owner"],
        tag: args["tag"],
        limit: args["limit"],
        server: Runtime.server()
      ]
      |> Enum.reject(fn {_k, v} -> is_nil(v) end)

    case GenAgentServer.task_list(opts) do
      {:ok, rows} ->
        metas = metas(Enum.map(rows, & &1["id"]))
        {:ok, %{"tasks" => Enum.map(rows, &row(&1, metas[&1["id"]]))}}

      error ->
        error(error)
    end
  end

  tool(:update,
    description:
      "The worker's report on its own task: state (working, needs_input, " <>
        "ready_for_review, stopped), report, and for needs_input a question and the " <>
        "options offered. report_key is the key in the task's prompt; gen_agent_server " <>
        "checks it.",
    access: @report,
    input: @report_input,
    output: @task_payload
  )

  @doc "Records a worker's report."
  @spec update(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def update(%{"task_id" => id} = args, caller) do
    id = short_id(id)

    with :ok <- shared(caller),
         :ok <- key_given(args["report_key"], caller) do
      opts =
        [
          report_key: args["report_key"],
          state: args["state"],
          report: args["report"],
          question: args["question"],
          options: args["options"],
          outputs: args["outputs"],
          server: Runtime.server()
        ]
        |> Enum.reject(fn {_k, v} -> is_nil(v) end)

      report(id, opts, commit_target(args["state"], id))
    end
  end

  defp report(id, opts, nil), do: with({:ok, task} <- task_update(id, opts), do: reported(task))
  defp report(id, opts, path), do: commit_then_report(id, opts, path)

  defp reported(task) do
    changed(task, "task_reported", "task #{task["id"]} reported #{task["state"]}")
    {:ok, %{"task" => to_data(task, bound_meta(task))}}
  end

  @doc false
  # The schemas of tasks_update, shared with its alias task_update.
  def report_input, do: @report_input

  @doc false
  def report_output, do: @task_payload

  tool(:message,
    description:
      "Send text to a task: delivered to its running turn, or submitted as the next prompt " <>
        "(which answers a needs_input question and resumes the same agent). Admins, or the " <>
        "task's own owner (with its owner key).",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "task_id" => @task_id,
        "text" => %{"type" => "string", "minLength" => 1},
        "expected_question" => %{
          "type" => "string",
          "description" =>
            "Send only while the task waits on exactly this question (needs_input); otherwise conflict, so a stale answer cannot reach a newer question."
        }
      },
      "required" => ["task_id", "text"]
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "task_id" => %{"type" => "string"},
        "route" => %{"type" => "string"},
        "job_id" => %{"type" => ["string", "null"]}
      },
      "required" => ["task_id", "route"]
    }
  )

  @doc "Sends text to a task."
  @spec message(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def message(%{"task_id" => id, "text" => text} = args, caller) do
    id = short_id(id)

    with :ok <- shared(caller),
         {:ok, task} <- fetch_task(id),
         :ok <- task_owner_caller(task, caller),
         :ok <- expected(task, args["expected_question"]) do
      do_message(
        id,
        text,
        caller,
        args["expected_question"] || waiting_on(task),
        args["expected_question"]
      )
    end
  end

  @doc false
  # The task as gen_agent_server has it (short id).
  def fetch(id), do: fetch_task(id)

  defp fetch_task(id) do
    case GenAgentServer.task_get(id, server: Runtime.server()) do
      {:ok, task} -> {:ok, task}
      error -> error(error)
    end
  end

  # A task is messaged by an admin or by its own owner, identified by the
  # owner's context key on the scoped token; no other owner reaches it.
  defp task_owner_caller(_task, %{"access" => "admin"}), do: :ok

  defp task_owner_caller(task, %{"access" => "scoped"} = caller) do
    owner = owner_of(task["owner"])

    case Keys.resolve(caller["context_key_hash"]) do
      {"owner", ^owner} when is_binary(owner) ->
        :ok

      nil ->
        {:error, :forbidden, "an owner's context key is required to message a task"}

      _ ->
        {:error, :forbidden, "only the task's own owner (or an admin) can message it"}
    end
  end

  defp task_owner_caller(_task, _caller), do: {:error, :forbidden, "not allowed"}

  # An early, friendlier refusal; gen_agent_server checks again in the same
  # call that sends, so an answer never reaches a newer question.
  defp expected(_task, nil), do: :ok

  defp expected(%{"state" => "needs_input", "question" => q}, q), do: :ok

  defp expected(task, _q), do: question_changed(task["id"])

  defp question_changed(id),
    do: {:error, :conflict, "task #{id} no longer waits on that question"}

  defp waiting_on(%{"state" => "needs_input", "question" => q}), do: q
  defp waiting_on(_task), do: nil

  # `question`: what the text answers. Sent as expected_question when the
  # caller gave one, and used to settle only that question's item.
  defp do_message(id, text, caller, question, expected) do
    opts = [from: who(caller), expected_question: expected, server: Runtime.server()]

    case GenAgentServer.task_message(id, text, opts) do
      {:ok, result} ->
        broadcast(%{"kind" => "task_messaged", "task_id" => id})

        append(
          id,
          "task_messaged",
          "#{who(caller)} sent task #{id} a message (#{result["route"]})"
        )

        Feeds.task_messaged(id, question, text, caller["decided_by"] || who(caller))

        {:ok,
         %{"task_id" => id, "route" => to_string(result["route"]), "job_id" => result["job_id"]}}

      error ->
        error(error)
    end
  end

  tool(:stop,
    description: "Cancel a task's job and mark it stopped. It can be messaged to resume.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{"task_id" => @task_id, "reason" => %{"type" => "string"}},
      "required" => ["task_id"]
    },
    output: @task_payload
  )

  @doc "Stops a task."
  @spec stop(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def stop(%{"task_id" => id} = args, caller) do
    id = short_id(id)

    with :ok <- shared(caller), do: do_stop(id, args, caller)
  end

  defp do_stop(id, args, caller) do
    case GenAgentServer.task_stop(id, reason: args["reason"], server: Runtime.server()) do
      {:ok, task} ->
        changed(task, "task_stopped", "#{who(caller)} stopped task #{id}")
        {:ok, %{"task" => to_data(task, meta(id))}}

      error ->
        error(error)
    end
  end

  tool(:close,
    description: "Close a task as done or dropped: its job is cancelled and its agent stopped.",
    access: @read,
    input: %{
      "type" => "object",
      "properties" => %{
        "task_id" => @task_id,
        "outcome" => %{"type" => "string", "enum" => ~w(done dropped)},
        "note" => %{"type" => "string"}
      },
      "required" => ["task_id", "outcome"]
    },
    output: @task_payload
  )

  @doc "Closes a task."
  @spec close(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def close(%{"task_id" => id, "outcome" => outcome} = args, caller) do
    id = short_id(id)

    with :ok <- shared(caller), do: do_close(id, outcome, args, caller)
  end

  defp do_close(id, outcome, args, caller) do
    case GenAgentServer.task_close(id, outcome, note: args["note"], server: Runtime.server()) do
      {:ok, task} ->
        meta = meta(id)
        # A closed task's worker has no more use for its context key.
        if meta, do: Keys.revoke("task", "start:" <> meta.start_key_hash)
        changed(task, "task_closed", "#{who(caller)} closed task #{id} as #{outcome}")
        {:ok, %{"task" => to_data(task, meta)}}

      error ->
        error(error)
    end
  end

  tool(:changes,
    description:
      "Without cursor: the open tasks and a cursor. With it: the task events after it, in " <>
        "order. The cursor stays valid across restarts.",
    access: [:admin],
    annotations: %{"readOnlyHint" => true},
    input: %{
      "cursor" => %{"type" => "string"},
      "owner" => %{"type" => "string"},
      "tag" => %{"type" => "string"},
      "limit" => %{"type" => "integer", "minimum" => 1, "maximum" => 200}
    },
    output: %{
      "type" => "object",
      "properties" => %{
        "cursor" => %{"type" => "string"},
        "snapshot" => %{"type" => "object"},
        "events" => %{"type" => "array", "items" => %{"type" => "object"}},
        "has_more" => %{"type" => "boolean"}
      },
      "required" => ["cursor"]
    }
  )

  @doc "Task changes after a cursor, or a snapshot."
  @spec changes(map()) :: Fio.Facility.result()
  def changes(args) do
    opts =
      [
        cursor: args["cursor"],
        owner: args["owner"],
        tag: args["tag"],
        limit: args["limit"],
        server: Runtime.server()
      ]
      |> Enum.reject(fn {_k, v} -> is_nil(v) end)

    case GenAgentServer.task_changes(opts) do
      {:ok, result} -> {:ok, result}
      error -> error(error)
    end
  end

  # ------------------------------------------------------------- helpers

  # A named scoped principal reaches only what its scope selects, and tasks
  # have no scope rules yet (as upstream, gen_agent_server 224): only admin,
  # the shared scoped token and runners (with a report key) use them.
  defp shared(%{"access" => access, "principal" => p})
       when access in ["scoped", "runner"] and is_binary(p) and p not in ["", access],
       do: {:error, :forbidden, "named principals cannot use tasks yet"}

  defp shared(_caller), do: :ok

  defp owner_exists(nil), do: :ok

  defp owner_exists(owner) do
    case Fio.Owners.get(%{"name" => owner}) do
      {:ok, %{"owner" => %{"state" => "retired"}}} ->
        {:error, :conflict, "owner #{owner} is retired"}

      {:ok, _} ->
        :ok

      error ->
        error
    end
  end

  # The start key names one start: the row written before it, the label on
  # its task, its Policy decision and its worktree. Random, or derived from
  # the idempotency key so a repeat of the same start finds the same row.
  # It is not given to the worker; gen_agent_server gives the report key.
  @doc false
  # The start row's id for an idempotency key (tests).
  def start_hash(idempotency_key), do: hash(start_key(idempotency_key))

  defp start_key(nil), do: Base.url_encode64(:crypto.strong_rand_bytes(18), padding: false)

  defp start_key(idempotency_key) do
    secret = Map.fetch!(Fio.MCP.state().tokens, :admin)

    # The prefix is the one fio used when this was the report key, so an
    # idempotent retry from before still finds its row.
    :crypto.mac(:hmac, :sha256, secret, "fio-task-report:" <> idempotency_key)
    |> binary_part(0, 18)
    |> Base.url_encode64(padding: false)
  end

  defp hash(key), do: :crypto.hash(:sha256, key) |> Base.encode16(case: :lower)

  # Written before the start. A repeat of an idempotent start keeps the
  # first.
  defp pending(key, request, caller) do
    meta = %Meta{
      start_key_hash: hash(key),
      started_by: who(caller),
      request_hash: request,
      inserted_at: DateTime.utc_now()
    }

    # A row left by a start that never bound takes this caller; a bound one
    # (an idempotent repeat) keeps its first.
    Repo.insert!(meta, on_conflict: :nothing, conflict_target: :start_key_hash)

    import Ecto.Query, only: [from: 2]

    unbound =
      from(m in Meta, where: m.start_key_hash == ^meta.start_key_hash and is_nil(m.task_id))

    # A different request is a different start: its brief is rendered anew.
    from(m in unbound, where: m.request_hash != ^request)
    |> Repo.update_all(set: [brief: nil])

    unbound |> Repo.update_all(set: [started_by: meta.started_by, request_hash: request])

    meta.start_key_hash
  end

  defp bind(hash, task_id) do
    import Ecto.Query, only: [from: 2]

    from(m in Meta, where: m.start_key_hash == ^hash and is_nil(m.task_id))
    |> Repo.update_all(set: [task_id: task_id])

    Repo.get!(Meta, hash)
  end

  defp meta(task_id), do: Repo.get_by(Meta, task_id: task_id)

  # A worker may report during its first turn, before the start has bound
  # its row: the task's label names the row.
  defp bound_meta(%{"id" => id} = task) do
    case {meta(id), task["labels"]} do
      {nil, %{@start_label => hash}} when is_binary(hash) -> bind(hash, id)
      {meta, _} -> meta
    end
  end

  # gen_agent_server checks any key it is given against the task's. Task
  # agents have no runner access, so its runner role would not reach them:
  # fio calls as admin and requires the key from anyone else, which is the
  # check gen_agent_server leaves to an embedding application.
  defp key_given(_key, %{"access" => "admin"}), do: :ok
  defp key_given(key, _caller) when is_binary(key), do: :ok

  defp key_given(_key, _caller),
    do: {:error, :forbidden, "report_key is required: it is in the task's prompt"}

  defp metas([]), do: %{}

  defp metas(ids) do
    import Ecto.Query, only: [from: 2]
    from(m in Meta, where: m.task_id in ^ids) |> Repo.all() |> Map.new(&{&1.task_id, &1})
  end

  @doc false
  def short_id(id) do
    node = Fio.Node.name()

    case Fio.Node.parse_id(id) do
      {:ok, %{"node" => ^node, "kind" => "task", "local" => local}} -> local
      _ -> id
    end
  end

  defp owner_of("leader"), do: nil
  defp owner_of(owner), do: owner

  defp to_data(task, meta) do
    %{
      "id" => Fio.Node.id("task", task["id"]),
      "task_id" => task["id"],
      "title" => task["title"],
      "state" => task["state"],
      "started_by" => meta && meta.started_by,
      "owner" => owner_of(task["owner"]),
      "persona" => task["persona"],
      "provider" => task["provider"],
      "agent" => task["agent"],
      "job" => task["job_id"],
      "last_report" => task["last_report"],
      "question" => task["question"],
      "options" => task["options"] || [],
      "outputs" => task["outputs"] || [],
      "tags" => task["tags"] || [],
      "priority" => task["priority"],
      "outcome" => task["outcome"],
      "at" => task["updated_at"]
    }
  end

  defp row(task, meta) do
    %{
      "id" => Fio.Node.id("task", task["id"]),
      "task_id" => task["id"],
      "title" => task["title"],
      "state" => task["state"],
      "started_by" => meta && meta.started_by,
      "owner" => owner_of(task["owner"]),
      "tags" => task["tags"] || [],
      "priority" => task["priority"],
      "at" => task["updated_at"]
    }
  end

  defp who(%{"principal" => p}) when is_binary(p) and p != "", do: p
  defp who(%{"access" => access}), do: access
  defp who(_caller), do: "unknown"

  defp changed(task, kind, summary) do
    append(task["id"], kind, summary)
    broadcast(%{"kind" => kind, "task_id" => task["id"], "state" => task["state"]})
    Feeds.task(task, kind)
  end

  defp append(id, kind, summary) do
    Fio.Activity.append(%{
      "facility" => "tasks",
      "kind" => kind,
      "subject" => Fio.Node.id("task", id),
      "summary" => summary
    })
  end

  defp broadcast(change), do: Phoenix.PubSub.broadcast(Fio.PubSub, topic(), {:tasks, change})

  defp error({:error, :tasks_disabled}),
    do: {:error, :unavailable, "tasks are not enabled on this node"}

  defp error({:error, {:unknown_task, id}}), do: {:error, :not_found, "task #{id} not found"}
  defp error({:error, :unreachable}), do: {:error, :not_found, "task not found"}
  defp error({:error, :task_closed}), do: {:error, :closed, "the task is closed"}

  defp error({:error, :question_changed}),
    do: {:error, :conflict, "the task no longer waits on that question"}

  defp error({:error, {:delivery_failed, _agent, :not_live}}),
    do:
      {:error, :unavailable,
       "the running turn cannot take an answer now; it was not sent, so try again when the task's job has finished"}

  defp error({:error, :idempotency_conflict}),
    do: {:error, :conflict, "idempotency_key was used for a different request"}

  defp error({:error, {:invalid_task, message}}), do: {:error, :invalid_input, message}

  defp error({:error, {:invalid_labels, reason}}),
    do: {:error, :invalid_input, "invalid labels: #{inspect(reason)}"}

  defp error({:error, {:unknown_agent, _}}),
    do: {:error, :not_found, "the task's agent is gone"}

  defp error({:error, :server_unavailable}),
    do: {:error, :unavailable, "the agent server is unavailable"}

  defp error({:error, {:task_store_failed, _}}),
    do: {:error, :unavailable, "the task store failed"}

  defp error({:error, code, message}) when is_atom(code), do: {:error, code, message}
  defp error(_other), do: {:error, :internal, "request failed"}
end
