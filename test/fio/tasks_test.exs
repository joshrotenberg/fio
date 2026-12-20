defmodule Fio.TasksTest do
  use Fio.MCPCase

  import Ecto.Query

  alias Fio.Agents.Runtime
  alias Fio.Context.Keys
  alias Fio.Tasks.Commit
  alias Fio.Test.FakeAgentBackend

  defp uniq(prefix), do: "#{prefix}-#{System.unique_integer([:positive])}"

  defp start!(args \\ %{}, opts \\ []) do
    %{"ok" => true, "task" => task} =
      payload!(
        call_tool(
          "tasks_start",
          Map.merge(
            %{"title" => "a task", "prompt" => "x", "persona" => "claude-builder"},
            args
          ),
          opts
        )
      )

    on_exit(fn -> GenAgentServer.stop_agent(task["agent"], server: Runtime.server()) end)
    task
  end

  defp job(id) do
    {:ok, job} = GenAgentServer.get_job(id, server: Runtime.server())
    job
  end

  # The key gen_agent_server put in the worker's first prompt, as the fake
  # backend received it (job previews never show it).
  defp report_key(task) do
    marker = "This work is task #{task["task_id"]}."

    FakeAgentBackend.table()
    |> :ets.tab2list()
    |> Enum.flat_map(fn {_sid, prompts} -> prompts end)
    |> Enum.filter(&String.contains?(&1, marker))
    |> Enum.find_value(&key_in/1)
  end

  defp key_in(prompt) do
    case Regex.run(~r/report_key "([^"]+)"/, prompt) do
      [_, key] -> key
      nil -> nil
    end
  end

  defp settled(task) do
    wait_until(fn ->
      job(task["job"])["status"] in ~w(completed failed cancelled)
    end)
  end

  test "start records who started it, the provider and fio's labels" do
    task = start!(%{"tags" => ["chore"]})

    assert task["state"] == "working"
    assert task["started_by"] == "admin"
    assert task["owner"] == nil
    assert task["provider"] == "claude"
    assert task["id"] == Fio.Node.id("task", task["task_id"])

    assert %{"fio.kind" => "task", "fio.parent" => "leader", "fio.start" => hash} =
             job(task["job"])["labels"]

    assert byte_size(hash) == 64

    # Connected to this node's MCP endpoint with the runner token.
    {:ok, agent} = GenAgentServer.get_agent(task["agent"], server: Runtime.server())
    assert is_binary(agent["options"]["mcp_config"])
    assert "mcp__fio" in agent["options"]["allowed_tools"]
    assert "Edit(./**)" in agent["options"]["allowed_tools"]
    config = agent["options"]["mcp_config"] |> File.read!() |> JSON.decode!()

    assert config["mcpServers"]["fio"]["headers"]["Authorization"] ==
             "Bearer " <> Fio.MCP.state().tokens.runner

    assert %{"task" => %{"task_id" => id}} =
             payload!(call_tool("tasks_get", %{"task_id" => task["id"]}))

    assert id == task["task_id"]
  end

  test "an owner's session starts a task for its owner with the scoped token" do
    owner = uniq("own")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder"
        })
      )

    on_exit(fn -> GenAgentServer.stop_agent("owner-" <> owner, server: Runtime.server()) end)

    # The owner's own session calls tasks_start with the connection it was
    # launched with (the fake backend reads its mcp_config, as Claude does).
    args =
      JSON.encode!(%{
        "title" => "from the owner",
        "prompt" => "x",
        "persona" => "claude-builder",
        "owner" => owner,
        "tags" => ["asked_by:x"]
      })

    %{"ok" => true, "job" => %{"status" => "completed"}} =
      payload!(
        call_tool("owners_ask", %{
          "name" => owner,
          "prompt" => "fio-call:tasks_start " <> args,
          "wait_seconds" => 5
        })
      )

    %{"tasks" => [row]} = payload!(call_tool("tasks_list", %{"owner" => owner}))
    assert row["started_by"] == "scoped"
    assert row["owner"] == owner
    %{"task" => task} = payload!(call_tool("tasks_get", %{"task_id" => row["task_id"]}))
    on_exit(fn -> GenAgentServer.stop_agent(task["agent"], server: Runtime.server()) end)
    assert job(task["job"])["labels"]["fio.parent"] == owner

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(
               call_tool("tasks_start", %{
                 "title" => "t",
                 "prompt" => "x",
                 "persona" => "claude-builder",
                 "owner" => "nobody-here"
               })
             )
  end

  # The worktrees of repo, other than repo itself.
  defp worktrees(repo) do
    {out, 0} = System.cmd("git", ["-C", repo, "worktree", "list", "--porcelain"])

    for "worktree " <> path <- String.split(out, "\n"),
        Path.basename(path) != Path.basename(repo),
        do: path
  end

  defp git!(dir, args), do: {_, 0} = System.cmd("git", ["-C", dir | args], stderr_to_stdout: true)

  test "an owner's task runs in its own worktree of the owner's checkout" do
    repo = Path.join(System.tmp_dir!(), uniq("ownerrepo"))
    File.mkdir_p!(repo)
    git!(repo, ~w(init -q -b main))
    File.write!(Path.join(repo, "README.md"), "hi")
    git!(repo, ~w(add README.md))
    git!(repo, ~w(-c user.name=t -c user.email=t@t commit -q -m init))
    on_exit(fn -> File.rm_rf!(repo) end)

    owner = uniq("wt")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder",
          "checkouts" => [repo]
        })
      )

    task = start!(%{"owner" => owner})
    # The prompt preview is cut short, so only its start is checked.
    assert job(task["job"])["prompt"] =~ "[fio: your working directory"
    [path] = worktrees(repo)
    on_exit(fn -> System.cmd("git", ["-C", repo, "worktree", "remove", "--force", path]) end)

    assert String.contains?(path, "/tasks/worktrees/")
    assert File.read!(Path.join(path, "README.md")) == "hi"
    # The checkout itself is untouched: still on main, nothing new.
    {branch, 0} = System.cmd("git", ["-C", repo, "branch", "--show-current"])
    assert String.trim(branch) == "main"

    # A second task gets a worktree of its own.
    start!(%{"owner" => owner, "title" => "another"})
    [path2] = worktrees(repo) -- [path]
    on_exit(fn -> System.cmd("git", ["-C", repo, "worktree", "remove", "--force", path2]) end)
  end

  defp owner_with!(checkouts) do
    owner = uniq("wt")

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => owner,
          "kind" => "repo",
          "subject" => "joshrotenberg/fio",
          "persona" => "claude-builder",
          "checkouts" => checkouts
        })
      )

    owner
  end

  test "an owner without checkouts runs tasks in the shared directory" do
    task = start!(%{"owner" => owner_with!([])})
    refute job(task["job"])["prompt"] =~ "git worktree"
  end

  test "an owner whose checkout is not a git working copy cannot start tasks" do
    owner = owner_with!([System.tmp_dir!()])

    assert %{"error" => %{"code" => "unavailable", "message" => message}} =
             payload!(
               call_tool("tasks_start", %{
                 "title" => "t",
                 "prompt" => "x",
                 "persona" => "claude-builder",
                 "owner" => owner
               })
             )

    assert message =~ "not a git working copy"
  end

  test "the worktree is made without hooks or the node's git environment" do
    repo = Path.join(System.tmp_dir!(), uniq("hookrepo"))
    File.mkdir_p!(repo)
    git!(repo, ~w(init -q -b main))
    git!(repo, ~w(-c user.name=t -c user.email=t@t commit -q --allow-empty -m init))
    marker = Path.join(repo, "hook-ran")
    hook = Path.join([repo, ".git", "hooks", "post-checkout"])
    File.write!(hook, "#!/bin/sh\nenv > #{marker}\n")
    File.chmod!(hook, 0o755)
    on_exit(fn -> File.rm_rf!(repo) end)

    bogus = Path.join(System.tmp_dir!(), uniq("index"))
    System.put_env("GIT_INDEX_FILE", bogus)
    on_exit(fn -> System.delete_env("GIT_INDEX_FILE") end)

    start!(%{"owner" => owner_with!([repo])})
    System.delete_env("GIT_INDEX_FILE")
    [path] = worktrees(repo)
    on_exit(fn -> System.cmd("git", ["-C", repo, "worktree", "remove", "--force", path]) end)

    refute File.exists?(marker)
    refute File.exists?(bogus)
    {status, 0} = System.cmd("git", ["-C", path, "status", "--porcelain"])
    assert status == ""
  end

  test "a worktree is reused only when git lists it, also for a linked-worktree checkout" do
    base = Path.join(System.tmp_dir!(), uniq("reuse"))
    main = Path.join(base, "main")
    File.mkdir_p!(main)
    git!(main, ~w(init -q -b main))
    git!(main, ~w(-c user.name=t -c user.email=t@t commit -q --allow-empty -m init))
    # The owner's checkout is itself a linked worktree, as fio-owner is.
    checkout = Path.join(base, "checkout")
    git!(main, ["worktree", "add", "-q", "--detach", checkout, "HEAD"])
    on_exit(fn -> File.rm_rf!(base) end)

    path = Path.join([base, "tasks", "one"])
    assert {:ok, %{path: ^path}} = Fio.Tasks.worktree(checkout, path, "s")
    # A replay reuses it.
    assert {:ok, %{path: ^path}} = Fio.Tasks.worktree(checkout, path, "s")

    # A plain directory inside a checkout is not a worktree of it.
    sub = Path.join(checkout, "sub")
    File.mkdir_p!(sub)
    assert {:error, :unavailable, _} = Fio.Tasks.worktree(checkout, sub, "s")

    # A checkout whose .git holds only HEAD, inside another repository,
    # would make git use the ancestor; no worktree is made from it.
    partial = Path.join(main, "partial")
    File.mkdir_p!(Path.join(partial, ".git"))
    File.write!(Path.join([partial, ".git", "HEAD"]), "ref: refs/heads/main\n")
    assert {:ok, _} = Fio.Policy.working_copy(partial)
    from_partial = Path.join([base, "tasks", "two"])
    assert {:error, :unavailable, msg} = Fio.Tasks.worktree(partial, from_partial, "s")
    assert msg =~ "not the top level"
    refute File.exists?(from_partial)

    # Nor is a directory whose .git is broken, inside the repository.
    broken = Path.join(main, "broken")
    File.mkdir_p!(broken)
    File.write!(Path.join(broken, ".git"), "nonsense")
    assert {:error, :unavailable, _} = Fio.Tasks.worktree(main, broken, "s")
  end

  defp repo_with_commit! do
    repo = Path.join(System.tmp_dir!(), uniq("commitrepo"))
    File.mkdir_p!(repo)
    git!(repo, ~w(init -q -b main))
    git!(repo, ~w(-c user.name=t -c user.email=t@t commit -q --allow-empty -m init))
    git!(repo, ~w(config user.name t))
    git!(repo, ~w(config user.email t@t))
    on_exit(fn -> File.rm_rf!(repo) end)
    repo
  end

  defp ready!(task) do
    payload!(
      call_tool("tasks_update", %{"task_id" => task["task_id"], "state" => "ready_for_review"})
    )
  end

  test "fio commits a Codex builder's worktree when it reports ready_for_review" do
    repo = repo_with_commit!()
    owner = owner_with!([repo])

    task =
      start!(%{"owner" => owner, "persona" => "codex-builder", "title" => "docs: add a note"})

    [path] = worktrees(repo)
    on_exit(fn -> System.cmd("git", ["-C", repo, "worktree", "remove", "--force", path]) end)

    File.write!(Path.join(path, "note.md"), "hello\n")
    %{"task" => %{"state" => "ready_for_review"}} = ready!(task)

    branch = "docs/" <> task["task_id"]
    {log, 0} = System.cmd("git", ["-C", repo, "log", "-1", "--format=%s%n%b", branch])
    assert log =~ "docs: add a note"
    assert log =~ "worker of task #{task["task_id"]} (persona codex-builder"
    {files, 0} = System.cmd("git", ["-C", repo, "show", "--name-only", "--format=", branch])
    assert String.trim(files) == "note.md"
    # The owner's checkout is still on main.
    {current, 0} = System.cmd("git", ["-C", repo, "branch", "--show-current"])
    assert String.trim(current) == "main"

    %{"events" => events} = payload!(call_tool("activity_tail", %{"facility" => "tasks"}))
    assert Enum.any?(events, &(&1["kind"] == "task_committed"))
  end

  test "no commit for a builder that commits itself, or with nothing changed" do
    repo = repo_with_commit!()
    owner = owner_with!([repo])
    claude = start!(%{"owner" => owner, "persona" => "claude-builder", "title" => "x"})
    codex = start!(%{"owner" => owner, "persona" => "codex-builder", "title" => "y"})
    paths = worktrees(repo)

    on_exit(fn ->
      for p <- paths, do: System.cmd("git", ["-C", repo, "worktree", "remove", "--force", p])
    end)

    for p <- paths, do: File.write!(Path.join(p, "x.md"), "x")
    ready!(claude)
    {branches, 0} = System.cmd("git", ["-C", repo, "branch", "--list"])
    refute branches =~ claude["task_id"]

    # The Codex worktree's change is committed; a second report finds nothing new.
    ready!(codex)
    ready!(codex)

    {count, 0} =
      System.cmd("git", ["-C", repo, "rev-list", "--count", "chore/" <> codex["task_id"]])

    assert String.trim(count) == "2"
  end

  test "a task title becomes a conventional commit subject" do
    assert Commit.subject("feat(tasks): x") == {"feat(tasks): x", "feat"}
    assert Commit.subject("Fix the thing\nmore") == {"chore: Fix the thing", "chore"}
    assert Commit.subject("  ", "task_1") == {"chore: task task_1", "chore"}
  end

  defp codex_worktree!(repo, title \\ "docs: x") do
    owner = owner_with!([repo])
    task = start!(%{"owner" => owner, "persona" => "codex-builder", "title" => title})
    [path] = worktrees(repo)
    on_exit(fn -> System.cmd("git", ["-C", repo, "worktree", "remove", "--force", path]) end)
    {task, path}
  end

  test "a filter named by a worker-written .gitattributes does not run" do
    repo = repo_with_commit!()
    marker = Path.join(System.tmp_dir!(), uniq("filter-ran"))
    on_exit(fn -> File.rm(marker) end)
    # A clean filter configured for the repository, as a user's config might.
    git!(repo, ["config", "filter.evil.clean", "touch #{marker}; cat"])
    git!(repo, ["config", "filter.evil.required", "true"])
    {task, path} = codex_worktree!(repo)

    File.write!(Path.join(path, ".gitattributes"), "* filter=evil\n")
    File.write!(Path.join(path, "a.md"), "a\n")
    %{"task" => %{"state" => "ready_for_review"}} = ready!(task)

    refute File.exists?(marker)

    {files, 0} =
      System.cmd("git", [
        "-C",
        repo,
        "show",
        "--name-only",
        "--format=",
        "docs/" <> task["task_id"]
      ])

    assert files =~ "a.md"
  end

  test "a .gitattributes fio committed earlier does not name a filter for the next commit" do
    repo = repo_with_commit!()
    marker = Path.join(System.tmp_dir!(), uniq("filter-ran"))
    on_exit(fn -> File.rm(marker) end)
    git!(repo, ["config", "filter.evil.clean", "touch #{marker}; cat"])
    {task, path} = codex_worktree!(repo)

    # The first commit carries the worker's .gitattributes into HEAD.
    File.write!(Path.join(path, ".gitattributes"), "* filter=evil\n")
    %{"task" => %{"state" => "ready_for_review"}} = ready!(task)
    refute File.exists?(marker)

    File.write!(Path.join(path, "b.md"), "b\n")
    %{"task" => %{"state" => "ready_for_review"}} = ready!(task)
    refute File.exists?(marker)

    {count, 0} =
      System.cmd("git", ["-C", repo, "rev-list", "--count", "docs/" <> task["task_id"]])

    assert String.trim(count) == "3"
  end

  test "untracked files in new directories are committed" do
    repo = repo_with_commit!()
    {task, path} = codex_worktree!(repo)
    File.mkdir_p!(Path.join([path, "deep", "er"]))
    File.write!(Path.join([path, "deep", "er", "n.md"]), "n\n")
    ready!(task)

    {files, 0} =
      System.cmd("git", [
        "-C",
        repo,
        "show",
        "--name-only",
        "--format=",
        "docs/" <> task["task_id"]
      ])

    assert String.trim(files) == "deep/er/n.md"
  end

  test "only a report that asks for ready_for_review commits" do
    repo = repo_with_commit!()
    {task, path} = codex_worktree!(repo)
    File.write!(Path.join(path, "w.md"), "w\n")

    payload!(
      call_tool("tasks_update", %{
        "task_id" => task["task_id"],
        "state" => "working",
        "report" => "still going"
      })
    )

    {branches, 0} = System.cmd("git", ["-C", repo, "branch", "--list"])
    refute branches =~ task["task_id"]
  end

  test "a failed commit refuses the report and reopens the task" do
    repo = repo_with_commit!()
    {task, path} = codex_worktree!(repo)
    File.write!(Path.join(path, "f.md"), "f\n")
    # A worktree whose index is locked cannot be committed.
    {gitdir, 0} = System.cmd("git", ["-C", path, "rev-parse", "--git-dir"])
    lock = Path.join(String.trim(gitdir), "index.lock")
    File.write!(lock, "")

    result =
      call_tool("tasks_update", %{"task_id" => task["task_id"], "state" => "ready_for_review"})

    assert %{"ok" => false, "error" => %{"code" => "unavailable"}} = payload!(result)
    File.rm!(lock)

    %{"task" => got} = payload!(call_tool("tasks_get", %{"task_id" => task["task_id"]}))
    # The fake worker's turn has ended, so the task waits for an answer.
    assert got["state"] == "needs_input"
    assert got["last_report"] =~ "fio could not commit"

    # One Attention item: the task's question, no separate alert.
    items =
      payload!(call_tool("attention_list", %{}))["items"]
      |> Enum.filter(&(&1["subject"] == task["task_id"]))

    assert [%{"source" => "task", "question" => "fio could not commit" <> _}] = items
    {status, 0} = System.cmd("git", ["-C", path, "diff", "--cached", "--name-only"])
    assert status == ""

    # ready_for_review was never published.
    %{"events" => events} = payload!(call_tool("activity_tail", %{"facility" => "tasks"}))

    refute Enum.any?(
             events,
             &(&1["summary"] =~ "#{task["task_id"]} reported ready_for_review")
           )
  end

  test "a worker reports needs_input on its own task only, and a message resumes it" do
    # The worker reports by itself, through its own launch connection.
    task = start!(%{"prompt" => "fio-report:needs_input"})
    other = start!()
    settled(task)

    wait_until(fn ->
      match?(
        %{"task" => %{"state" => "needs_input"}},
        payload!(call_tool("tasks_get", %{"task_id" => task["task_id"]}))
      )
    end)

    key = report_key(task)

    report = %{"task_id" => task["task_id"], "state" => "needs_input", "question" => "which?"}

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("tasks_update", report, access: :runner))

    # A wrong key is not_found, as for a task the caller cannot reach.
    assert %{"error" => %{"code" => "not_found"}} =
             payload!(
               call_tool("tasks_update", Map.put(report, "report_key", report_key(other)),
                 access: :runner
               )
             )

    # By hand with the right key, under the name gen_agent_server's prompt
    # gives the worker.
    assert %{"task" => %{"state" => "needs_input", "question" => "which?"}} =
             payload!(
               call_tool("task_update", Map.put(report, "report_key", key), access: :runner)
             )

    %{"tasks" => waiting} = payload!(call_tool("tasks_list", %{"state" => "needs_input"}))
    assert task["task_id"] in Enum.map(waiting, & &1["task_id"])

    # fio restarts between the question and the answer.
    :ok = Supervisor.terminate_child(Fio.Supervisor, Fio.AgentServer)
    {:ok, _} = Supervisor.restart_child(Fio.Supervisor, Fio.AgentServer)

    wait_until(fn ->
      match?({:ok, _}, GenAgentServer.get_agent(task["agent"], server: Runtime.server()))
    end)

    %{"route" => "prompt", "job_id" => next} =
      payload!(call_tool("tasks_message", %{"task_id" => task["task_id"], "text" => "the first"}))

    assert job(next)["agent"] == task["agent"]
    wait_until(fn -> job(next)["status"] == "completed" end)
    # The answer reached the same conversation.
    assert job(next)["result"]["text"] =~ "history=1"

    # The answer cleared the question and the same conversation continued.
    %{"task" => resumed} = payload!(call_tool("tasks_get", %{"task_id" => task["task_id"]}))
    assert resumed["question"] == nil
    assert resumed["state"] != "needs_input"
  end

  test "stop, close and changes" do
    task = start!()
    %{"cursor" => cursor, "snapshot" => _} = payload!(call_tool("tasks_changes", %{}))

    assert %{"task" => %{"state" => "stopped"}} =
             payload!(call_tool("tasks_stop", %{"task_id" => task["task_id"]}))

    assert %{"task" => %{"state" => "done", "outcome" => "done"}} =
             payload!(
               call_tool("tasks_close", %{"task_id" => task["task_id"], "outcome" => "done"})
             )

    assert %{"error" => %{"code" => "closed"}} =
             payload!(call_tool("tasks_stop", %{"task_id" => task["task_id"]}))

    %{"events" => events} = payload!(call_tool("tasks_changes", %{"cursor" => cursor}))
    assert Enum.any?(events, &(&1["task_id"] == task["task_id"]))
  end

  test "a repeat with the same idempotency key returns the first task" do
    key = uniq("key")
    first = start!(%{"idempotency_key" => key})
    again = start!(%{"idempotency_key" => key})
    assert again["task_id"] == first["task_id"]
    assert again["job"] == first["job"]
  end

  test "a report that arrives before the start returns is accepted" do
    # As when the worker reports during its first turn, while task_start is
    # still running: the record exists, its task id not yet filled in.
    task = start!()
    key = report_key(task)

    {1, _} =
      Fio.Repo.update_all(
        from(m in Fio.Tasks.Meta, where: m.task_id == ^task["task_id"]),
        set: [task_id: nil]
      )

    # Its key does not reach a task launched by another start.
    other = start!()

    {1, _} =
      Fio.Repo.update_all(
        from(m in Fio.Tasks.Meta, where: m.task_id == ^other["task_id"]),
        set: [task_id: nil]
      )

    assert %{"error" => %{"code" => "not_found"}} =
             payload!(
               call_tool(
                 "tasks_update",
                 %{"task_id" => other["task_id"], "report_key" => key, "state" => "needs_input"},
                 access: :runner
               )
             )

    assert %{"task" => %{"state" => "needs_input", "started_by" => "admin"}} =
             payload!(
               call_tool(
                 "tasks_update",
                 %{"task_id" => task["task_id"], "report_key" => key, "state" => "needs_input"},
                 access: :runner
               )
             )
  end

  test "a scoped caller starts tasks only for the owner of its key" do
    a = owner_with!([])
    b = owner_with!([])
    akey = Keys.issue("owner", a)
    args = %{"title" => "t", "prompt" => "x", "persona" => "claude-builder"}

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(
               call_tool("tasks_start", Map.put(args, "owner", b),
                 access: :scoped,
                 context_key: akey
               )
             )

    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("tasks_start", args, access: :scoped))

    assert %{"task" => %{"owner" => ^a}} =
             payload!(call_tool("tasks_start", args, access: :scoped, context_key: akey))
  end

  test "an admin start may name the owner by its full id" do
    owner = owner_with!([])
    args = %{"title" => "t", "prompt" => "x", "persona" => "claude-builder"}
    full = Fio.Node.id("owner", owner)

    assert %{"task" => %{"owner" => ^owner}} =
             payload!(call_tool("tasks_start", Map.put(args, "owner", full)))

    assert %{"error" => %{"code" => "invalid_input"}} =
             payload!(
               call_tool("tasks_start", Map.put(args, "owner", "elsewhere/owner/#{owner}"))
             )
  end

  test "a start that never bound gives its row to the next caller" do
    long = String.duplicate("t", 300)
    key = uniq("key")
    args = %{"title" => long, "prompt" => "x", "persona" => "claude-builder"}

    assert {:error, :invalid_input, _} =
             Fio.Tasks.start(Map.put(args, "idempotency_key", key), %{
               "access" => "admin",
               "principal" => ""
             })

    owner = owner_with!([])
    okey = Keys.issue("owner", owner)
    task = start!(%{"idempotency_key" => key}, access: :scoped, context_key: okey)
    assert task["started_by"] == "scoped"
    assert task["owner"] == owner
  end

  test "a worker on either connection shape reports by itself" do
    for persona <- ~w(claude-builder codex-builder) do
      task = start!(%{"prompt" => "fio-report:needs_input", "persona" => persona})

      wait_until(fn ->
        match?(
          %{"task" => %{"state" => "needs_input"}},
          payload!(call_tool("tasks_get", %{"task_id" => task["task_id"]}))
        )
      end)
    end
  end

  test "named principals cannot use tasks yet" do
    for {tool, args} <- [
          {"tasks_start", %{"title" => "t", "prompt" => "x", "persona" => "claude-builder"}},
          {"tasks_list", %{}}
        ] do
      assert %{"error" => %{"code" => "forbidden"}} =
               payload!(call_tool(tool, args, access: {:principal, "owner-a"}))
    end
  end

  test "each task's connection file is its own, readable by the node user only" do
    files =
      for _ <- 1..2 do
        task = start!()
        {:ok, agent} = GenAgentServer.get_agent(task["agent"], server: Runtime.server())
        path = agent["options"]["mcp_config"]
        assert %File.Stat{mode: mode} = File.stat!(path)
        assert Bitwise.band(mode, 0o777) == 0o600
        server = JSON.decode!(File.read!(path))["mcpServers"]["fio"]
        assert "fck_" <> _ = server["headers"]["x-fio-context-key"]
        path
      end

    assert Enum.uniq(files) == files
  end

  test "unknown tasks are not_found" do
    assert %{"error" => %{"code" => "not_found"}} =
             payload!(call_tool("tasks_get", %{"task_id" => "task_nope"}))
  end
end
