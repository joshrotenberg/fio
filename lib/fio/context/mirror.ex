defmodule Fio.Context.Mirror do
  @moduledoc """
  Writes durable Context entries to a context repository (design.md,
  Context, Mirror).

  `enqueue/1` runs inside `context_put`'s transaction and only marks an
  entry `pending`. `sync/0` does the git work: rebase onto the remote,
  read edits back, write and commit pending entries, push. The server runs
  it on a timer, so `context_put` never waits on the repository.
  """
  use GenServer

  import Ecto.Query

  alias Fio.Context
  alias Fio.Context.Entry
  alias Fio.Context.Mirror.File, as: MFile
  alias Fio.Context.Mirror.Row
  alias Fio.Repo

  @kinds ~w(decision plan fact)
  @writable ["proposed", "note"]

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
          interval_ms: cfg[:interval_ms] || 60_000
        }
    end
  end

  @doc "Whether a repository is configured."
  @spec enabled?() :: boolean()
  def enabled?, do: config() != nil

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
  """
  @spec enqueue(Entry.t()) :: :ok
  def enqueue(%Entry{} = e) do
    with cfg when cfg != nil <- config(),
         true <- mirrors?(e, cfg) do
      now = DateTime.utc_now()

      case Repo.get(Row, e.id) do
        nil ->
          Repo.insert!(%Row{entry_id: e.id, state: "pending", revision: 0, updated_at: now})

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
  commit pending entries, push. Returns a summary; failures are in it and
  in Activity, never raised.
  """
  @spec sync() :: map()
  def sync do
    case config() do
      nil -> %{enabled: false}
      cfg -> run(cfg)
    end
  end

  defp run(cfg) do
    pulled = pull(cfg)
    conflicts = conflicted(pulled)
    mark_conflicts(conflicts)
    edits = read_back(cfg)
    written = write_pending(cfg)
    pushed = push(cfg, pulled)

    %{enabled: true, conflicts: conflicts, edits: edits, written: written, pushed: pushed}
  end

  defp conflicted({:ok, paths}), do: paths
  defp conflicted(_), do: []

  # -- pull

  defp pull(cfg) do
    case git(cfg, ["fetch", "--quiet", cfg.remote, cfg.branch]) do
      {_, 0} -> rebase(cfg, [])
      {out, _} -> {:error, "fetch failed: " <> String.trim(out)}
    end
  end

  defp rebase(cfg, conflicts) do
    upstream = "#{cfg.remote}/#{cfg.branch}"

    case git(cfg, ["rebase", "--quiet", upstream]) do
      {_, 0} -> {:ok, conflicts}
      {out, _} -> resolve(cfg, conflicts, out)
    end
  end

  # During a rebase "ours" is the upstream side: keep it for every
  # conflicted file, then go on.
  defp resolve(cfg, conflicts, out) do
    if rebasing?(cfg) do
      {list, 0} = git(cfg, ["diff", "--name-only", "--diff-filter=U"])
      paths = String.split(list, "\n", trim: true)

      if paths == [] do
        git(cfg, ["rebase", "--abort"])
        {:error, "rebase failed: " <> String.trim(out)}
      else
        Enum.each(paths, &keep_upstream(cfg, &1))
        continue(cfg, conflicts ++ paths)
      end
    else
      {:error, "rebase failed: " <> String.trim(out)}
    end
  end

  defp keep_upstream(cfg, path) do
    case git(cfg, ["checkout", "--ours", "--", path]) do
      {_, 0} -> git(cfg, ["add", "--", path])
      _ -> git(cfg, ["rm", "--quiet", "--", path])
    end
  end

  defp continue(cfg, conflicts) do
    step =
      case git(cfg, ["diff", "--cached", "--quiet"]) do
        {_, 0} -> ["rebase", "--skip"]
        _ -> ["rebase", "--continue"]
      end

    case git(cfg, step) do
      {_, 0} ->
        if rebasing?(cfg), do: resolve(cfg, conflicts, ""), else: {:ok, conflicts}

      {out, _} ->
        resolve(cfg, conflicts, out)
    end
  end

  defp rebasing?(cfg) do
    Enum.any?(["rebase-merge", "rebase-apply"], fn dir ->
      {p, 0} = git(cfg, ["rev-parse", "--git-path", dir])
      File.dir?(Path.expand(String.trim(p), cfg.path))
    end)
  end

  defp mark_conflicts([]), do: :ok

  defp mark_conflicts(paths) do
    for row <- from(r in Row, where: r.path in ^paths) |> Repo.all() do
      save(row, state: "conflict", error: "the repository's version was kept in a rebase")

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
    from(r in Row, where: not is_nil(r.path))
    |> Repo.all()
    |> Enum.flat_map(&read_one(cfg, &1))
  end

  defp read_one(cfg, row) do
    with %Entry{} = e <- Repo.get(Entry, row.entry_id),
         {:ok, content} <- File.read(Path.join(cfg.path, row.path)) do
      %{status: status, text: text} = MFile.parse(content, e.kind)
      row = if status != row.file_status, do: save(row, file_status: status), else: row

      if text != "" and MFile.hash(text) != row.written_hash and String.trim(e.text) != text,
        do: [apply_edit(e, row, text)],
        else: []
    else
      {:error, :enoent} ->
        save(row, file_status: "deleted")
        []

      _ ->
        []
    end
  end

  # The repository wins: its text becomes the next revision. A pending fio
  # edit it replaces is reported as a conflict.
  defp apply_edit(e, row, text) do
    lost = e.revision > row.revision

    {:ok, e} =
      Repo.transaction(fn ->
        # The row first, so the new revision is not queued to be written back.
        save(row,
          revision: e.revision + 1,
          written_hash: MFile.hash(text),
          state: if(lost, do: "conflict", else: row.state),
          error: if(lost, do: "a repository edit replaced fio's pending edit", else: row.error)
        )

        Context.repository_revision(e, text)
      end)

    activity(
      "mirror_edit",
      e.id,
      "a context repository edit to #{row.path} is #{e.id} revision #{e.revision}"
    )

    e.id
  end

  # -- write

  defp write_pending(cfg) do
    pending = from(r in Row, where: r.state == "pending", order_by: r.updated_at) |> Repo.all()
    written = Enum.flat_map(pending, &write_one(cfg, &1))
    reindex(cfg)
    written
  end

  defp write_one(cfg, row) do
    case Repo.get(Entry, row.entry_id) do
      nil ->
        []

      %Entry{} = e when row.file_status not in [nil | @writable] ->
        save(row,
          revision: e.revision,
          state: "pushed",
          error: "the file is #{row.file_status}; fio no longer writes it"
        )

        activity(
          "mirror_dropped",
          e.id,
          "fio's edit to #{row.path} was dropped: the file is #{row.file_status}"
        )

        []

      %Entry{} = e ->
        write_file(cfg, row, e)
    end
  end

  defp write_file(cfg, row, e) do
    path = row.path || MFile.new_path(e, cfg.node_topic, &taken?(cfg, &1))
    status = row.file_status || MFile.initial_status(e)
    readme_path = Path.join(MFile.section(e), "README.md")

    full = Path.join(cfg.path, path)
    File.mkdir_p!(Path.dirname(full))
    File.write!(full, MFile.render(e, status, read(full)))

    readme_full = Path.join(cfg.path, readme_path)
    readme = read(readme_full)
    File.write!(readme_full, MFile.index(readme, e, path, status))

    verb = if row.path, do: "update", else: if(e.kind == "decision", do: "propose", else: "add")

    message =
      "docs(#{MFile.section(e)}): #{verb} #{MFile.title(e.text) |> String.downcase() |> String.slice(0, 60)}"

    commit(cfg, [path, readme_path], message)

    save(row,
      path: path,
      state: "committed",
      revision: e.revision,
      written_hash: MFile.hash(e.text),
      file_status: status,
      error: nil
    )

    [e.id]
  end

  # An index row lost to a rebase conflict is added again for files fio has
  # not pushed yet.
  defp reindex(cfg) do
    for row <- from(r in Row, where: r.state == "committed" and not is_nil(r.path)) |> Repo.all(),
        %Entry{} = e <- [Repo.get(Entry, row.entry_id)] do
      readme_path = Path.join(MFile.section(e), "README.md")
      readme = read(Path.join(cfg.path, readme_path))

      if not MFile.indexed?(readme, row.path) do
        File.write!(
          Path.join(cfg.path, readme_path),
          MFile.index(readme, e, row.path, row.file_status)
        )

        commit(
          cfg,
          [readme_path],
          "docs(#{MFile.section(e)}): index #{Path.basename(row.path, ".md")}"
        )
      end
    end
  end

  defp taken?(cfg, path),
    do:
      File.exists?(Path.join(cfg.path, path)) or
        Repo.exists?(from(r in Row, where: r.path == ^path))

  defp read(path) do
    case File.read(path) do
      {:ok, c} -> c
      _ -> nil
    end
  end

  defp commit(cfg, paths, message) do
    with {_, 0} <- git(cfg, ["add", "--" | paths]),
         {_, code} when code != 0 <- git(cfg, ["diff", "--cached", "--quiet"]),
         {_, 0} <- git(cfg, ["commit", "--quiet", "-m", message]) do
      :ok
    else
      {_, 0} -> :ok
      {out, _} -> raise "git commit failed: " <> String.trim(out)
    end
  end

  # -- push

  defp push(cfg, pulled) do
    result =
      with {:ok, _} <- pulled,
           {count, 0} <- git(cfg, ["rev-list", "--count", "#{cfg.remote}/#{cfg.branch}..HEAD"]) do
        if String.trim(count) == "0", do: :ok, else: do_push(cfg)
      else
        {:error, message} -> {:error, message}
        {out, _} -> {:error, String.trim(out)}
      end

    case result do
      :ok ->
        from(r in Row, where: r.state == "committed")
        |> Repo.update_all(set: [state: "pushed", error: nil, updated_at: DateTime.utc_now()])

        :persistent_term.erase({__MODULE__, :failing})
        :ok

      {:error, message} ->
        failed(message)
        {:error, message}
    end
  end

  defp do_push(cfg) do
    case git(cfg, ["push", "--quiet", cfg.remote, "HEAD:#{cfg.branch}"]) do
      {_, 0} -> :ok
      {out, _} -> {:error, "push failed: " <> String.trim(out)}
    end
  end

  # Reported once per failure streak.
  defp failed(message) do
    from(r in Row, where: r.state == "committed")
    |> Repo.update_all(set: [error: String.slice(message, 0, 500)])

    unless :persistent_term.get({__MODULE__, :failing}, false) do
      :persistent_term.put({__MODULE__, :failing}, true)

      activity(
        "mirror_push_failed",
        nil,
        "the context repository sync failed and will be retried: " <> message
      )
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
      "summary" => String.slice(summary, 0, 500)
    })
  end

  defp git(cfg, args) do
    System.cmd("git", ["-C", cfg.path | args],
      stderr_to_stdout: true,
      env: [{"GIT_TERMINAL_PROMPT", "0"}, {"GIT_EDITOR", "true"}]
    )
  end
end
