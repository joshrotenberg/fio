defmodule Fio.Context.Mirror do
  @moduledoc """
  Writes durable Context entries to a context repository (design.md,
  Context, Mirror).

  `enqueue/1` runs inside `context_put`'s transaction and only marks an
  entry `pending`. `sync/0` does the git work: rebase onto the remote,
  read edits back, write and commit pending entries, push. The server runs
  it on a timer, so `context_put` never waits on the repository.

  The clone is fio's alone. git runs hardened (no hooks, no fsmonitor, no
  system config, no attributes, a scrubbed environment), no path fio reads
  or writes may be or pass through a symlink, and fio refuses to sync a
  clone where someone else committed or staged anything.
  """
  use GenServer

  import Ecto.Query

  alias Fio.Attention.Feeds
  alias Fio.Context
  alias Fio.Context.Entry
  alias Fio.Context.Mirror.Clone
  alias Fio.Context.Mirror.File, as: MFile
  alias Fio.Context.Mirror.Row
  alias Fio.Repo
  alias Fio.Tasks.Git

  @kinds ~w(decision plan fact)
  # The status a file must have for fio to write it: a decision only while
  # proposed, a note while it is a note.
  defp writable?(status, "decisions/" <> _), do: status == "proposed"
  defp writable?(status, _path), do: status == "note"
  # git's empty tree: attributes come from nowhere, so no filter runs.
  @empty_tree "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

  # ------------------------------------------------------------ config

  @doc "The mirror configuration, or nil when no repository is configured."
  @spec config() :: map() | nil
  def config do
    cfg = Application.get_env(:fio, __MODULE__, [])

    case cfg[:path] do
      nil ->
        nil

      path ->
        %{
          path: Path.expand(path),
          remote: cfg[:remote] || "origin",
          branch: cfg[:branch] || "main",
          owner_kinds: cfg[:owner_kinds] || ["project", "topic"],
          node_topic: cfg[:node_topic] || "fio",
          url: cfg[:url],
          interval_ms: cfg[:interval_ms] || 60_000
        }
    end
  end

  @doc "Whether a repository is configured."
  @spec enabled?() :: boolean()
  def enabled?, do: config() != nil

  # The repository's identity: the remote's configured URL
  # (`remote.<name>.url`, never a pushurl). Read again at every sync and
  # cached for enqueue, which runs inside context_put.
  defp repo_id(cfg) do
    key = {__MODULE__, :repo, cfg.path, cfg.remote}
    :persistent_term.get(key, nil) || refresh_repo(cfg)
  end

  # `url:` in the configuration, else the remote's `remote.<name>.url`.
  defp refresh_repo(cfg) do
    id =
      case cfg[:url] || git(cfg, ["config", "--get", "remote.#{cfg.remote}.url"]) do
        url when is_binary(url) -> url
        {:ok, url} -> String.trim(url)
        _ -> "unknown:" <> cfg.path
      end

    :persistent_term.put({__MODULE__, :repo, cfg.path, cfg.remote}, id)
    id
  end

  @doc false
  # Forgets the cached remote URL (tests change it).
  def forget_repo(cfg), do: :persistent_term.erase({__MODULE__, :repo, cfg.path, cfg.remote})

  # ------------------------------------------------------------ server

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(_opts) do
    case config() do
      nil ->
        :ignore

      cfg ->
        Process.send_after(self(), :tick, 5_000)
        {:ok, %{interval: cfg.interval_ms}}
    end
  end

  @impl true
  def handle_info(:tick, state) do
    try do
      sync()
    rescue
      e -> require(Logger).error("context mirror sync failed: " <> Exception.message(e))
    end

    Process.send_after(self(), :tick, state.interval)
    {:noreply, state}
  end

  # ------------------------------------------------------------ enqueue

  @doc """
  Marks a written entry for the mirror when it qualifies. Called inside the
  write's transaction, so a pending row exists exactly when the revision does.
  A row from another repository starts over in this one.
  """
  @spec enqueue(Entry.t()) :: :ok
  def enqueue(%Entry{} = e) do
    with cfg when cfg != nil <- config(),
         true <- mirrors?(e, cfg) do
      now = DateTime.utc_now()
      repo = repo_id(cfg)

      case Repo.get(Row, e.id) do
        nil ->
          Repo.insert!(%Row{
            entry_id: e.id,
            repo: repo,
            state: "pending",
            revision: 0,
            updated_at: now
          })

        %Row{repo: other} = row when other != repo ->
          row
          |> Ecto.Changeset.change(
            repo: repo,
            path: nil,
            state: "pending",
            revision: 0,
            written_hash: nil,
            file_status: nil,
            error: nil,
            updated_at: now
          )
          |> Repo.update!()

        %Row{revision: r} = row when e.revision > r ->
          row |> Ecto.Changeset.change(state: "pending", updated_at: now) |> Repo.update!()

        _ ->
          :ok
      end
    end

    :ok
  end

  defp mirrors?(%Entry{kind: k}, _cfg) when k not in @kinds, do: false
  defp mirrors?(%Entry{handover: true}, _cfg), do: false
  defp mirrors?(%Entry{scope: "node"}, _cfg), do: true

  defp mirrors?(%Entry{scope: "owner", scope_id: name}, cfg) do
    case Repo.get_by(Fio.Owners.Owner, name: name) do
      %{kind: kind} -> kind in cfg.owner_kinds
      nil -> false
    end
  end

  defp mirrors?(_e, _cfg), do: false

  @doc "The mirror rows for some entries, by entry id."
  @spec rows([String.t()]) :: %{String.t() => Row.t()}
  def rows([]), do: %{}

  def rows(ids),
    do: from(r in Row, where: r.entry_id in ^ids) |> Repo.all() |> Map.new(&{&1.entry_id, &1})

  # ------------------------------------------------------------ sync

  @doc """
  One pass: rebase onto the remote, read repository edits back, write and
  commit pending entries, drop edits to files adopted meanwhile, push.
  Returns a summary; failures are in it and in Activity, never raised.
  """
  @spec sync() :: map()
  def sync do
    case config() do
      nil ->
        %{enabled: false}

      cfg ->
        :persistent_term.put({__MODULE__, :syncing}, true)

        try do
          run(Map.put(cfg, :repo, refresh_repo(cfg)))
        after
          :persistent_term.put({__MODULE__, :syncing}, false)
        end
    end
  end

  @doc "Whether a sync (fetch, commit or push) is running now."
  @spec syncing?() :: boolean()
  def syncing?, do: :persistent_term.get({__MODULE__, :syncing}, false)

  defp run(cfg) do
    with :ok <- clone_ok(cfg),
         :ok <- url_bound(cfg),
         # Offline, fio still commits locally; the push waits for a fetch.
         fetched = fetch(cfg),
         :ok <- fio_only(cfg),
         {:ok, conflicts} <- rebase(cfg) do
      record_head(cfg)
      mark_conflicts(cfg, conflicts)
      edits = read_back(cfg)
      written = write_pending(cfg)

      {dropped, pushed} =
        case prepare_push(cfg) do
          {:ok, dropped} -> {dropped, push(cfg, fetched)}
          {:error, message} -> {[], push(cfg, {:error, message})}
        end

      record_head(cfg)

      %{
        enabled: true,
        conflicts: conflicts,
        edits: edits,
        written: written,
        dropped: dropped,
        pushed: pushed
      }
    else
      {:error, message} ->
        failed(cfg, message)
        %{enabled: true, error: message}
    end
  end

  defp upstream(cfg), do: "#{cfg.remote}/#{cfg.branch}"

  defp fetch(cfg) do
    # From the one configured URL, by full ref, into the remote-tracking ref.
    refspec = "+refs/heads/#{cfg.branch}:refs/remotes/#{cfg.remote}/#{cfg.branch}"

    case git(cfg, ["fetch", "--quiet", "--no-tags", cfg.repo, refspec], transport: true) do
      {:ok, _} -> :ok
      {:error, out} -> {:error, "fetch failed: " <> String.trim(out)}
    end
  end

  # -- the clone is fio's

  # Nothing staged or changed in tracked files, and HEAD where fio left it
  # (or, the first time, no local commits at all).
  defp fio_only(cfg) do
    with {:ok, ""} <- git(cfg, ["status", "--porcelain", "--untracked-files=no"]),
         {:ok, head} <- git(cfg, ["rev-parse", "HEAD"]),
         :ok <- head_ours(cfg, String.trim(head)) do
      :ok
    else
      {:ok, changes} ->
        refused(
          "the clone has changes fio did not make: " <> String.slice(String.trim(changes), 0, 200)
        )

      {:error, :foreign_head} ->
        refused("the clone has commits fio did not make")

      {:error, out} ->
        {:error, String.trim(out)}
    end
  end

  # The clone is a real directory, the top of its own work tree, and the
  # node topic is a single path component.
  defp clone_ok(cfg) do
    cond do
      symlink?(cfg.path) or not File.dir?(cfg.path) ->
        refused("#{cfg.path} is not a directory (or is a symlink)")

      not single_component?(cfg.node_topic) ->
        refused("node_topic must be one path component, not #{inspect(cfg.node_topic)}")

      true ->
        top_level(cfg)
    end
  end

  defp top_level(cfg) do
    case git(cfg, ["rev-parse", "--show-toplevel"]) do
      {:ok, top} ->
        if real(String.trim(top)) == real(cfg.path),
          do: :ok,
          else: refused("#{cfg.path} is inside another checkout, not a clone of its own")

      {:error, out} ->
        refused("#{cfg.path} is not a git clone: " <> String.trim(out))
    end
  end

  defp single_component?(t),
    do: is_binary(t) and t not in ["", ".", ".."] and Path.split(t) == [t] and t != ".git"

  defp real(path) do
    case System.cmd("realpath", [path], stderr_to_stdout: true) do
      {out, 0} -> String.trim(out)
      _ -> path
    end
  end

  # Before any transport: the configured URL is the one the clone was first
  # synced with, and no insteadOf or pushInsteadOf rewrite applies to it.
  defp url_bound(cfg) do
    bound = with %Clone{repo: repo} <- Repo.get(Clone, cfg.path), do: repo

    cond do
      bound && bound != cfg.repo ->
        refused("the clone was set up for #{bound}, but the configured url is #{cfg.repo}")

      rewritten?(cfg) ->
        refused("an insteadOf or pushInsteadOf rule rewrites #{cfg.repo}")

      true ->
        :ok
    end
  end

  defp rewritten?(cfg) do
    resolved =
      case git(cfg, ["ls-remote", "--get-url", cfg.repo]) do
        {:ok, url} -> String.trim(url)
        _ -> nil
      end

    rules =
      case git(cfg, ["config", "--get-regexp", ~S"^url\..*\.(insteadof|pushinsteadof)$"]) do
        {:ok, out} ->
          out
          |> String.split("\n", trim: true)
          |> Enum.map(&(&1 |> String.split(" ", parts: 2) |> List.last()))

        _ ->
          []
      end

    resolved != cfg.repo or Enum.any?(rules, &String.starts_with?(cfg.repo, &1))
  end

  defp head_ours(cfg, head) do
    case Repo.get(Clone, cfg.path) do
      %Clone{head: ^head} -> :ok
      %Clone{} -> {:error, :foreign_head}
      nil -> no_local_commits(cfg)
    end
  end

  # The first sync of a clone: it must have nothing of its own yet.
  defp no_local_commits(cfg) do
    case git(cfg, ["rev-list", "--count", "#{upstream(cfg)}..HEAD"]) do
      {:ok, count} -> if String.trim(count) == "0", do: :ok, else: {:error, :foreign_head}
      error -> error
    end
  end

  defp refused(message) do
    {:error, "refused: " <> message <> "; fio syncs only a clone of its own"}
  end

  defp record_head(cfg) do
    {:ok, head} = git(cfg, ["rev-parse", "HEAD"])

    Repo.insert!(
      %Clone{
        path: cfg.path,
        repo: cfg.repo,
        head: String.trim(head),
        updated_at: DateTime.utc_now()
      },
      on_conflict: {:replace, [:repo, :head, :updated_at]},
      conflict_target: :path
    )
  end

  # -- rebase

  defp rebase(cfg) do
    case git(cfg, ["rebase", "--quiet", upstream(cfg)]) do
      {:ok, _} -> {:ok, []}
      {:error, out} -> resolve(cfg, [], out, 50)
    end
  end

  # During a rebase "ours" is the upstream side: keep it for every
  # conflicted file, then go on. Anything else aborts the rebase.
  defp resolve(cfg, conflicts, out, 0), do: abort(cfg, conflicts, out)

  defp resolve(cfg, conflicts, out, tries) do
    with true <- rebasing?(cfg),
         {:ok, list} <- git(cfg, ["diff", "--name-only", "-z", "--diff-filter=U"]),
         [_ | _] = paths <- String.split(list, <<0>>, trim: true),
         :ok <- keep_upstream(cfg, paths) do
      continue(cfg, conflicts ++ paths, tries - 1)
    else
      _ -> abort(cfg, conflicts, out)
    end
  end

  defp keep_upstream(cfg, paths) do
    Enum.reduce_while(paths, :ok, fn path, :ok ->
      result =
        case git(cfg, ["checkout", "--ours", "--", path]) do
          {:ok, _} -> git(cfg, ["add", "--", path])
          _ -> git(cfg, ["rm", "--quiet", "--", path])
        end

      case result do
        {:ok, _} -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp continue(cfg, conflicts, tries) do
    step =
      case git(cfg, ["diff", "--cached", "--quiet"]) do
        {:ok, _} -> ["rebase", "--skip"]
        _ -> ["-c", "core.editor=true", "rebase", "--continue"]
      end

    case git(cfg, step) do
      {:ok, _} ->
        if rebasing?(cfg), do: resolve(cfg, conflicts, "", tries), else: {:ok, conflicts}

      {:error, out} ->
        resolve(cfg, conflicts, out, tries)
    end
  end

  defp abort(cfg, conflicts, out) do
    why = String.slice(String.trim(out), 0, 300)

    case git(cfg, ["rebase", "--abort"]) do
      {:ok, _} ->
        mark_conflicts(cfg, conflicts)
        {:error, "rebase failed and was aborted: " <> why}

      {:error, abort_out} ->
        {:error,
         "rebase failed (#{why}) and could not be aborted: " <>
           String.slice(String.trim(abort_out), 0, 300)}
    end
  end

  defp rebasing?(cfg) do
    Enum.any?(["rebase-merge", "rebase-apply"], fn dir ->
      case git(cfg, ["rev-parse", "--git-path", dir]) do
        {:ok, p} -> File.dir?(Path.expand(String.trim(p), cfg.path))
        _ -> false
      end
    end)
  end

  defp mark_conflicts(_cfg, []), do: :ok

  defp mark_conflicts(cfg, paths) do
    for row <- from(r in Row, where: r.repo == ^cfg.repo and r.path in ^paths) |> Repo.all() do
      save(row, state: "conflict", error: "the repository's version was kept in a rebase")

      Feeds.mirror_conflict(row.entry_id, row.path)

      activity(
        "mirror_conflict",
        row.entry_id,
        "the context repository's version of #{row.path} was kept over fio's; #{row.entry_id} is marked conflict"
      )
    end

    :ok
  end

  # -- read back

  defp read_back(cfg) do
    from(r in Row, where: r.repo == ^cfg.repo and not is_nil(r.path))
    |> Repo.all()
    |> Enum.flat_map(&read_one(cfg, &1))
  end

  defp read_one(cfg, row) do
    with %Entry{} = e <- Repo.get(Entry, row.entry_id),
         {:ok, content} <- read_safe(cfg, row.path),
         true <- String.valid?(content) || {:error, "#{row.path} is not UTF-8 text"} do
      %{status: status, text: text} = MFile.parse(content, kind_of(row.path))
      row = if status != row.file_status, do: save(row, file_status: status), else: row

      # Only while the file still takes edits and the entry still mirrors
      # here: an adopted file's later edits are the repository's own.
      if importable?(cfg, row, e, status) and text != "" and
           MFile.hash(text) != row.written_hash and String.trim(e.text) != text,
         do: apply_edit(e, row, text),
         else: []
    else
      {:error, :enoent} ->
        save(row, file_status: "deleted")
        []

      {:error, reason} when is_binary(reason) ->
        save(row, error: reason)
        []

      _ ->
        []
    end
  end

  defp importable?(cfg, row, e, status),
    do: writable?(status, row.path) and eligibility_reason(cfg, row, e) == nil

  # The repository wins: its text becomes the next revision, after the same
  # checks context_put makes. A pending fio edit it replaces is reported as
  # a conflict. If fio wrote a newer revision meanwhile, the edit waits for
  # the next pass.
  defp apply_edit(e, row, text) do
    case Context.check_text(text) do
      :ok ->
        apply_checked(e, row, text)

      {:error, _, message} ->
        save(row, written_hash: MFile.hash(text), error: "repository edit refused: " <> message)

        activity(
          "mirror_edit_refused",
          e.id,
          "a context repository edit to #{row.path} was refused: " <> message
        )

        []
    end
  end

  defp apply_checked(e, row, text) do
    case Repo.transaction(fn -> revise_from_repo(e, row, text) end) do
      {:ok, e} ->
        activity(
          "mirror_edit",
          e.id,
          "a context repository edit to #{row.path} is #{e.id} revision #{e.revision}"
        )

        [e.id]

      {:error, :stale} ->
        []
    end
  end

  defp revise_from_repo(e, row, text) do
    lost = e.revision > row.revision

    # The row first, so the new revision is not queued to be written back.
    save(row,
      revision: e.revision + 1,
      written_hash: MFile.hash(text),
      state: if(lost, do: "conflict", else: row.state),
      error: if(lost, do: "a repository edit replaced fio's pending edit", else: row.error)
    )

    case Context.repository_revision(e, text) do
      {:ok, e} -> e
      :stale -> Repo.rollback(:stale)
    end
  end

  # -- write

  defp write_pending(cfg, exclude \\ []) do
    pending =
      from(r in Row,
        where: r.repo == ^cfg.repo and r.state == "pending" and r.entry_id not in ^exclude,
        order_by: r.updated_at
      )
      |> Repo.all()

    written = Enum.flat_map(pending, &write_one(cfg, &1))
    reindex(cfg, exclude)
    written
  end

  defp write_one(cfg, row) do
    case Repo.get(Entry, row.entry_id) do
      nil ->
        []

      %Entry{} = e ->
        case skip_reason(cfg, row, e) do
          nil -> write_file(cfg, row, e)
          why -> drop(row, e, why)
        end
    end
  end

  # Checked at write time: whether the entry still qualifies, still belongs
  # in the file's section, and the file still takes fio's edits.
  defp skip_reason(cfg, row, e) do
    eligibility_reason(cfg, row, e) || status_reason(row)
  end

  defp eligibility_reason(cfg, row, e) do
    cond do
      not mirrors?(e, cfg) ->
        "the entry no longer mirrors here"

      row.path && not String.starts_with?(row.path, MFile.section(e) <> "/") ->
        "the entry no longer mirrors here (its kind moved to another section)"

      true ->
        nil
    end
  end

  defp status_reason(%Row{path: nil}), do: nil

  defp status_reason(row) do
    if writable?(row.file_status, row.path),
      do: nil,
      else: "the file is #{row.file_status || "without a status"}; fio no longer writes it"
  end

  defp drop(row, e, why) do
    save(row, revision: e.revision, state: "pushed", error: why)
    activity("mirror_dropped", e.id, "fio's edit to #{row.path || e.id} was dropped: " <> why)
    []
  end

  defp write_file(cfg, row, e) do
    path = row.path || existing(cfg, e) || MFile.new_path(e, cfg.node_topic, &taken?(cfg, &1))
    readme_path = Path.join(MFile.section(e), "README.md")

    with {:ok, full} <- safe(cfg, path),
         {:ok, readme_full} <- safe(cfg, readme_path),
         # Before any read, so a FIFO or other special file cannot block it.
         :ok <- tracked_or_new(cfg, path, full),
         :ok <- tracked_or_new(cfg, readme_path, readme_full),
         existing = read(full),
         status = existing_status(existing, e) || MFile.initial_status(e),
         true <- writable?(status, path) || {:error, "the file is #{status}"},
         true <-
           MFile.format_ok?(existing, e) ||
             {:error, "#{path} has no Decision section fio can find"} do
      File.mkdir_p!(Path.dirname(full))
      File.write!(full, MFile.render(e, status, existing))
      File.write!(readme_full, MFile.index(read(readme_full), e, path, status))

      verb = verb(existing, e)
      subject = MFile.title(e.text) |> String.downcase() |> String.slice(0, 60)
      commit(cfg, [path, readme_path], "docs(#{MFile.section(e)}): #{verb} #{subject}")

      row =
        save(row,
          path: path,
          state: "committed",
          revision: e.revision,
          written_hash: MFile.hash(e.text),
          file_status: status,
          error: nil
        )

      requeue_if_newer(row)
      [e.id]
    else
      {:error, reason} ->
        save(row, path: path, error: reason)
        activity("mirror_refused", e.id, "fio did not write #{path}: #{reason}")
        []
    end
  end

  defp verb(existing, _e) when is_binary(existing), do: "update"
  defp verb(nil, %Entry{kind: "decision"}), do: "propose"
  defp verb(nil, _e), do: "add"

  # A revision written while the file was being written is queued again.
  defp requeue_if_newer(row) do
    case Repo.get(Entry, row.entry_id) do
      %Entry{revision: r} when r > row.revision -> save(row, state: "pending")
      _ -> row
    end
  end

  defp existing_status(nil, _e), do: nil
  defp existing_status(content, e), do: MFile.parse(content, e.kind).status || "without a status"

  # A file fio wrote before for this entry (a crash between the commit and
  # recording it), found by the entry id it names.
  defp existing(cfg, e) do
    decisions = if e.kind == "decision", do: decision_files(cfg), else: []

    notes =
      case read_safe(cfg, "notes/README.md") do
        {:ok, c} -> c
        _ -> nil
      end

    MFile.find(e.kind, e.id, decisions, notes)
  end

  defp decision_files(cfg) do
    with {:ok, dir} <- safe(cfg, "decisions"),
         {:ok, names} <- File.ls(dir) do
      for name <- names,
          String.ends_with?(name, ".md"),
          path = "decisions/" <> name,
          {:ok, content} <- [read_safe(cfg, path)],
          do: {path, content}
    else
      _ -> []
    end
  end

  # An index row lost to a rebase conflict is added again for files fio has
  # not pushed yet.
  defp reindex(cfg, exclude) do
    rows =
      from(r in Row,
        where:
          r.repo == ^cfg.repo and r.state == "committed" and not is_nil(r.path) and
            r.entry_id not in ^exclude
      )
      |> Repo.all()

    for row <- rows,
        %Entry{} = e <- [Repo.get(Entry, row.entry_id)],
        eligibility_reason(cfg, row, e) == nil do
      readme_path = Path.join(MFile.section(e), "README.md")

      with {:ok, full} <- safe(cfg, readme_path),
           :ok <- tracked_or_new(cfg, readme_path, full),
           readme = read(full),
           false <- MFile.indexed?(readme, row.path) do
        File.write!(full, MFile.index(readme, e, row.path, row.file_status))

        commit(
          cfg,
          [readme_path],
          "docs(#{MFile.section(e)}): index #{Path.basename(row.path, ".md")}"
        )
      end
    end
  end

  # -- before the push

  # The whole outgoing range is checked against the fetched upstream, file
  # by file: each changed file must be a section index or an entry file of
  # this repository whose entry still qualifies and whose upstream status
  # still takes fio's edits. If an entry fails, fio's unpushed commits are
  # rebuilt from the upstream tip without it and checked again; its drop is
  # recorded only once the rebuilt range passes. Anything else stops the push.
  defp prepare_push(cfg) do
    case validate_range(cfg) do
      {:ok, []} -> {:ok, []}
      {:ok, bad} -> rebuild(cfg, bad)
      {:error, message} -> {:error, message}
    end
  end

  defp rebuild(cfg, bad) do
    bad_ids = Enum.map(bad, fn {row, _} -> row.entry_id end)

    from(r in Row,
      where: r.repo == ^cfg.repo and r.state == "committed" and r.entry_id not in ^bad_ids
    )
    |> Repo.update_all(set: [state: "pending", updated_at: DateTime.utc_now()])

    # Entries the rewrite would skip are left out too, and their drops wait
    # with the others until the rebuilt range passes.
    bad = bad ++ skipped_pending(cfg, bad_ids)
    bad_ids = Enum.map(bad, fn {row, _} -> row.entry_id end)

    with {:ok, _} <- git(cfg, ["reset", "--quiet", "--hard", upstream(cfg)]),
         _ = record_head(cfg),
         _ = write_pending(cfg, bad_ids),
         {:ok, []} <- validate_range(cfg) do
      for {row, why} <- bad, do: drop(row, Repo.get(Entry, row.entry_id), why)
      {:ok, bad_ids}
    else
      {:ok, still} ->
        {:error,
         "the rebuilt commits still change #{Enum.map_join(still, ", ", fn {r, _} -> r.path end)}"}

      {:error, out} ->
        {:error, "rebuilding fio's commits failed: " <> String.trim(out)}
    end
  end

  defp skipped_pending(cfg, exclude) do
    for row <-
          from(r in Row,
            where: r.repo == ^cfg.repo and r.state == "pending" and r.entry_id not in ^exclude
          )
          |> Repo.all(),
        e = Repo.get(Entry, row.entry_id),
        why = if(e, do: skip_reason(cfg, row, e), else: "the entry is gone"),
        do: {row, why}
  end

  defp validate_range(cfg) do
    # Every path any outgoing commit touches, not only the tip's net change.
    case git(cfg, [
           "log",
           "--diff-merges=separate",
           "--format=",
           "--name-only",
           "--no-renames",
           "-z",
           "#{upstream(cfg)}..HEAD"
         ]) do
      {:ok, out} ->
        out
        |> String.split(<<0>>, trim: true)
        |> Enum.uniq()
        |> Enum.reduce_while({:ok, []}, &collect_outgoing(cfg, &1, &2))

      {:error, out} ->
        {:error, String.trim(out)}
    end
  end

  defp collect_outgoing(cfg, path, {:ok, bad}) do
    case check_outgoing(cfg, path) do
      :ok -> {:cont, {:ok, bad}}
      {:bad, more} -> {:cont, {:ok, more ++ bad}}
      {:error, message} -> {:halt, {:error, message}}
    end
  end

  # A section index may only gain rows that link to fio's own files, each
  # for an entry that still mirrors into that section.
  defp check_outgoing(cfg, readme) when readme in ["decisions/README.md", "notes/README.md"] do
    section = Path.dirname(readme)

    case git(cfg, ["diff", "--no-ext-diff", "--unified=0", upstream(cfg), "HEAD", "--", readme]) do
      {:ok, diff} ->
        diff
        |> String.split("\n")
        |> Enum.filter(&(String.starts_with?(&1, "+") and not String.starts_with?(&1, "+++")))
        |> Enum.reduce_while({:bad, []}, &check_index_line(cfg, section, readme, &1, &2))
        |> case do
          {:bad, []} -> :ok
          other -> other
        end

      {:error, out} ->
        {:error, String.trim(out)}
    end
  end

  defp check_outgoing(cfg, path) do
    case Repo.one(from(r in Row, where: r.repo == ^cfg.repo and r.path == ^path)) do
      nil ->
        {:error, "the outgoing commits change #{path}, which is not one of fio's entry files"}

      row ->
        case push_block(cfg, row) do
          nil -> :ok
          why -> {:bad, [{row, why}]}
        end
    end
  end

  defp check_index_line(cfg, section, readme, line, {:bad, acc}) do
    targets = Regex.scan(~r/\]\(([^)\s]+\.md)\)/, line, capture: :all_but_first) |> List.flatten()

    rows =
      for t <- targets,
          do:
            Repo.one(
              from(r in Row, where: r.repo == ^cfg.repo and r.path == ^Path.join(section, t))
            )

    text = line |> String.replace_prefix("+", "") |> String.trim()

    cond do
      # fio also refreshes the index's `updated` date.
      text == "" or Regex.match?(~r/\Aupdated: \d{4}-\d{2}-\d{2}\z/, text) ->
        {:cont, {:bad, acc}}

      targets == [] or Enum.any?(rows, &is_nil/1) ->
        {:halt,
         {:error,
          "the outgoing commits add a row to #{readme} that is not for one of fio's files"}}

      true ->
        bad = for row <- rows, why = push_block(cfg, row), do: {row, why}
        {:cont, {:bad, bad ++ acc}}
    end
  end

  defp push_block(cfg, row) do
    e = Repo.get(Entry, row.entry_id)

    cond do
      e == nil ->
        "the entry is gone"

      skip = eligibility_reason(cfg, row, e) ->
        skip

      true ->
        case git(cfg, ["show", "#{upstream(cfg)}:#{row.path}"]) do
          {:ok, content} -> status_block(MFile.parse(content, kind_of(row.path)).status, row.path)
          {:error, _} -> nil
        end
    end
  end

  defp status_block(status, path) do
    if writable?(status, path),
      do: nil,
      else: "the file is #{status || "without a status"} upstream; fio no longer writes it"
  end

  # -- push

  defp push(cfg, {:error, message}) do
    failed(cfg, message)
    {:error, message}
  end

  defp push(cfg, :ok) do
    result =
      case git(cfg, ["rev-list", "--count", "#{upstream(cfg)}..HEAD"]) do
        {:ok, count} ->
          if String.trim(count) == "0", do: :ok, else: pushed(cfg, String.trim(count))

        {:error, out} ->
          {:error, String.trim(out)}
      end

    case result do
      :ok ->
        {_, pushed} =
          from(r in Row,
            where: r.repo == ^cfg.repo and r.state == "committed",
            select: r.entry_id
          )
          |> Repo.update_all(set: [state: "pushed", error: nil, updated_at: DateTime.utc_now()])

        Feeds.mirror_ok(cfg.repo)
        Feeds.mirror_cleared(pushed)

        :persistent_term.erase({__MODULE__, :failing, cfg.path})
        :ok

      {:error, message} ->
        failed(cfg, message)
        {:error, message}
    end
  end

  defp pushed(cfg, count) do
    with :ok <- do_push(cfg) do
      activity("mirror_pushed", nil, "pushed #{count} commit(s) to #{cfg.repo} #{cfg.branch}")
      :ok
    end
  end

  defp do_push(%{repo: "unknown:" <> _}), do: {:error, "the remote has no configured url"}

  defp do_push(cfg) do
    # To the remote's configured URL itself, so a pushurl or extra push URLs
    # do not apply, and without tags.
    case git(
           cfg,
           ["push", "--quiet", "--no-follow-tags", cfg.repo, "HEAD:refs/heads/#{cfg.branch}"],
           transport: true
         ) do
      {:ok, _} -> :ok
      {:error, out} -> {:error, "push failed: " <> String.trim(out)}
    end
  end

  # Reported once per failure streak.
  defp failed(cfg, message) do
    Feeds.mirror_failed(cfg.repo, message)

    from(r in Row, where: r.repo == ^cfg.repo and r.state in ["pending", "committed"])
    |> Repo.update_all(set: [error: message |> Fio.Activity.redact() |> String.slice(0, 500)])

    unless :persistent_term.get({__MODULE__, :failing, cfg.path}, false) do
      :persistent_term.put({__MODULE__, :failing, cfg.path}, true)

      activity(
        "mirror_sync_failed",
        nil,
        "the context repository sync failed and will be retried: " <> message
      )
    end
  end

  # ------------------------------------------------------------ files

  # How a file is laid out follows its section, not the entry's kind now.
  defp kind_of("decisions/" <> _), do: "decision"
  defp kind_of(_path), do: "note"

  # A path inside the clone that is not, and does not pass through, a symlink.
  defp safe(cfg, rel) do
    parts = Path.split(rel)

    if Path.type(rel) != :relative or ".." in parts or ".git" in parts,
      do: {:error, "#{rel} is outside the repository's files"},
      else: no_links(cfg, rel, parts)
  end

  defp no_links(cfg, rel, parts) do
    parts
    |> Enum.scan(&Path.join(&2, &1))
    |> Enum.find(&symlink?(Path.join(cfg.path, &1)))
    |> case do
      nil -> {:ok, Path.join(cfg.path, rel)}
      link -> {:error, "#{link} is a symlink; fio does not follow links"}
    end
  end

  defp symlink?(path) do
    case File.lstat(path) do
      {:ok, %{type: :symlink}} -> true
      _ -> false
    end
  end

  defp read_safe(cfg, rel) do
    with {:ok, full} <- safe(cfg, rel) do
      cond do
        not File.exists?(full) -> {:error, :enoent}
        not File.regular?(full) -> {:error, "#{rel} is not a regular file"}
        true -> File.read(full)
      end
    end
  end

  defp read(path) do
    case File.read(path) do
      {:ok, c} -> c
      _ -> nil
    end
  end

  # A destination that exists must be tracked: fio never commits a file
  # someone left untracked in the clone.
  defp tracked_or_new(cfg, rel, full) do
    cond do
      not File.exists?(full) -> :ok
      not File.regular?(full) -> {:error, "#{rel} is not a regular file"}
      match?({:ok, _}, git(cfg, ["ls-files", "--error-unmatch", "--", rel])) -> :ok
      true -> {:error, "#{rel} exists but is not tracked; fio does not commit it"}
    end
  end

  defp taken?(cfg, path),
    do:
      File.exists?(Path.join(cfg.path, path)) or
        Repo.exists?(from(r in Row, where: r.repo == ^cfg.repo and r.path == ^path))

  defp commit(cfg, paths, message) do
    with {:ok, _} <- git(cfg, ["add", "--" | paths]),
         {:error, _} <- git(cfg, ["diff", "--cached", "--quiet", "--" | paths]),
         {:ok, _} <- git(cfg, ["commit", "--quiet", "-m", message, "--" | paths]) do
      record_head(cfg)
      :ok
    else
      {:ok, _} -> :ok
      {:error, out} -> raise "git commit failed: " <> String.trim(out)
    end
  end

  # ------------------------------------------------------------ helpers

  defp save(row, changes) do
    row
    |> Ecto.Changeset.change(Keyword.put(changes, :updated_at, DateTime.utc_now()))
    |> Repo.update!()
  end

  defp activity(kind, entry_id, summary) do
    Fio.Activity.append(%{
      "facility" => "context",
      "kind" => kind,
      "subject" => entry_id && Fio.Node.id("context", entry_id),
      "summary" => summary
    })
  end

  # Only fetch and push (transport: true) get the SSH agent.
  defp git(cfg, args, opts \\ []) do
    Git.run(cfg.path, args,
      attr_source: @empty_tree,
      keep_env: if(opts[:transport], do: ["SSH_AUTH_SOCK"], else: []),
      env: [{"GIT_TERMINAL_PROMPT", "0"}, {"GIT_LITERAL_PATHSPECS", "1"}]
    )
  end
end
