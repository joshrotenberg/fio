defmodule Fio.Context.MirrorTest do
  use Fio.MCPCase

  alias Fio.Context.Keys
  alias Fio.Context.Mirror
  alias Fio.Context.Mirror.Row

  # A bare remote, fio's clone and a second clone standing in for Josh.
  setup do
    root = Path.join(System.tmp_dir!(), "fio-mirror-#{System.unique_integer([:positive])}")
    remote = Path.join(root, "remote.git")
    fio = Path.join(root, "fio")
    josh = Path.join(root, "josh")
    File.mkdir_p!(root)
    sh!(root, ["init", "--quiet", "--bare", "-b", "main", remote])
    sh!(root, ["clone", "--quiet", remote, josh])
    identity!(josh)

    File.mkdir_p!(Path.join(josh, "decisions"))
    File.mkdir_p!(Path.join(josh, "notes"))

    File.write!(Path.join(josh, "decisions/README.md"), """
    ---
    title: Decisions
    status: note
    updated: 2026-12-18
    ---
    # Decisions

    | Date | Decision | Scope | Status |
    |---|---|---|---|
    | 2026-12-18 | [An older one](2026-12-18-older.md) | global | proposed |
    """)

    File.write!(Path.join(josh, "notes/README.md"), """
    ---
    title: Notes
    status: note
    updated: 2026-12-18
    ---
    # Notes

    | Topic | Note | Source |
    |---|---|---|
    """)

    sh!(josh, ["add", "-A"])
    sh!(josh, ["commit", "--quiet", "-m", "docs: start"])
    sh!(josh, ["push", "--quiet", "origin", "main"])
    sh!(root, ["clone", "--quiet", remote, fio])
    identity!(fio)

    Application.put_env(:fio, Mirror, path: fio)

    on_exit(fn ->
      Application.delete_env(:fio, Mirror)
      File.rm_rf!(root)
    end)

    %{remote: remote, fio: fio, josh: josh}
  end

  defp sh!(dir, args) do
    {out, 0} = System.cmd("git", ["-C", dir | args], stderr_to_stdout: true)
    out
  end

  defp identity!(dir) do
    sh!(dir, ["config", "user.name", "Test"])
    sh!(dir, ["config", "user.email", "test@example.invalid"])
    sh!(dir, ["config", "commit.gpgsign", "false"])
  end

  # The remote goes away and comes back, as a network would.
  defp offline!(cfg) do
    remote = Path.join(Path.dirname(cfg.path), "remote.git")
    File.rename!(remote, remote <> ".off")
  end

  defp online!(cfg) do
    remote = Path.join(Path.dirname(cfg.path), "remote.git")
    File.rename!(remote <> ".off", remote)
  end

  defp pull!(dir), do: sh!(dir, ["pull", "--quiet", "--rebase", "origin", "main"])

  defp put!(args) do
    %{"entry" => e} = payload!(call_tool("context_put", args))
    e
  end

  defp get!(id), do: payload!(call_tool("context_get", %{"id" => id}))["entry"]

  defp owner!(kind) do
    name = "mir-#{System.unique_integer([:positive])}"

    %{"ok" => true} =
      payload!(
        call_tool("owners_create", %{
          "name" => name,
          "kind" => kind,
          "subject" => if(kind == "repo", do: "joshrotenberg/fio", else: "a topic"),
          "persona" => "claude-builder"
        })
      )

    name
  end

  defp mirror_events(kind) do
    %{"events" => events} = payload!(call_tool("activity_tail", %{"limit" => 50}))
    Enum.filter(events, &(&1["facility"] == "context" and &1["kind"] == kind))
  end

  test "a node decision becomes a proposed file with its index row, pushed", %{josh: josh} do
    e =
      put!(%{
        "scope" => "node",
        "kind" => "decision",
        "text" => "Use SQLite for the queue\n\nIt is enough."
      })

    assert get!(e["id"])["mirror"]["state"] == "pending"

    Mirror.sync()
    m = get!(e["id"])["mirror"]
    assert m["state"] == "pushed"
    assert m["path"] =~ ~r"^decisions/\d{4}-\d{2}-\d{2}-use-sqlite-for-the-queue\.md$"

    pull!(josh)
    file = File.read!(Path.join(josh, m["path"]))
    assert file =~ ~s(title: "Use SQLite for the queue")
    assert file =~ "status: proposed"
    assert file =~ ~r/updated: \d{4}-\d{2}-\d{2}/

    assert file =~
             ~r/## Context\n\nProposed from fio by admin, at node scope \(global\)\. Source: Context entry `ctx_[0-9a-f]+`\./

    assert file =~
             "## Decision\n\nUse SQLite for the queue\n\nIt is enough.\n\n## Consequences\n\nNot yet recorded."

    refute file =~ "scope:"

    readme = File.read!(Path.join(josh, "decisions/README.md"))

    assert readme =~
             "[Use SQLite for the queue](#{Path.basename(m["path"])}) | global | proposed |"

    assert readme =~ "An older one"

    log = sh!(josh, ["log", "-1", "--format=%s%n%b"])
    assert log =~ "docs(decisions): propose use sqlite for the queue"
    refute log =~ ~r/co-authored|claude/i
  end

  test "a topic owner's fact is a note; a repo owner's and a note entry never mirror" do
    topic = owner!("topic")
    repo = owner!("repo")
    admin = %{"access" => "admin", "principal" => ""}

    {:ok, %{"entry" => fact}} =
      Fio.Context.put(
        %{"scope" => "owner", "scope_id" => topic, "kind" => "fact", "text" => "The API is v2"},
        admin
      )

    {:ok, %{"entry" => skipped}} =
      Fio.Context.put(
        %{"scope" => "owner", "scope_id" => repo, "kind" => "decision", "text" => "Repo thing"},
        admin
      )

    note = put!(%{"scope" => "node", "kind" => "note", "text" => "just a note"})

    Mirror.sync()
    m = get!(fact["id"])["mirror"]
    assert m["state"] == "pushed"
    assert m["path"] == "notes/#{topic}/the-api-is-v2.md"
    assert m["file_status"] == "note"
    assert get!(skipped["id"])["mirror"] == nil
    assert get!(note["id"])["mirror"] == nil

    content = File.read!(Path.join(Mirror.config().path, m["path"]))
    assert content =~ "scope: project:#{topic}"

    assert File.read!(Path.join(Mirror.config().path, "notes/README.md")) =~
             "| #{topic} | [The API is v2](#{topic}/the-api-is-v2.md) |"
  end

  test "an edit made in the repository becomes the entry's next revision", %{josh: josh} do
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "Ship weekly"})
    Mirror.sync()
    path = get!(e["id"])["mirror"]["path"]

    pull!(josh)
    file = Path.join(josh, path)
    File.write!(file, String.replace(File.read!(file), "Ship weekly", "Ship every two weeks"))
    sh!(josh, ["commit", "--quiet", "-am", "docs(decisions): revise"])
    sh!(josh, ["push", "--quiet", "origin", "main"])

    Mirror.sync()
    entry = get!(e["id"])
    assert entry["text"] == "Ship every two weeks"
    assert entry["author"] == "repository"
    assert entry["revision"] == 2

    # fio's later edit applies on top, and is written back.
    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Ship every two weeks, on Mondays"})
    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "on Mondays"
    # Other sections are kept when fio rewrites the decision.
    File.write!(file, String.replace(File.read!(file), "Not yet recorded.", "Fewer releases."))
    sh!(josh, ["commit", "--quiet", "-am", "docs(decisions): consequences"])
    sh!(josh, ["push", "--quiet", "origin", "main"])
    Mirror.sync()
    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Ship every two weeks, on Tuesdays"})
    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "on Tuesdays"
    assert File.read!(file) =~ "## Consequences\n\nFewer releases."
    assert get!(e["id"])["mirror"]["state"] == "pushed"
  end

  test "in a rebase conflict the repository's version is kept", %{josh: josh} do
    e = put!(%{"scope" => "node", "kind" => "fact", "text" => "Port is 4747"})
    Mirror.sync()
    path = get!(e["id"])["mirror"]["path"]

    pull!(josh)
    file = Path.join(josh, path)

    File.write!(
      file,
      String.replace(File.read!(file), "Port is 4747\n", "Port is 4747 (Josh's edit)\n")
    )

    sh!(josh, ["commit", "--quiet", "-am", "docs(notes): josh"])
    sh!(josh, ["push", "--quiet", "origin", "main"])

    # fio's own edit, committed before it sees Josh's.
    put!(%{"id" => e["id"], "kind" => "fact", "text" => "Port is 4747 (fio's edit)"})
    cfg = Mirror.config()
    offline!(cfg)
    Mirror.sync()

    online!(cfg)

    Mirror.sync()

    entry = get!(e["id"])
    assert entry["mirror"]["state"] == "conflict"
    assert entry["text"] =~ "Josh's edit"
    assert mirror_events("mirror_conflict") != []
    pull!(josh)
    assert File.read!(file) =~ "Josh's edit"
    refute File.read!(file) =~ "fio's edit"
  end

  test "an index row lost to a conflict is added again", %{josh: josh} do
    cfg = Mirror.config()

    # Josh adds a row while fio, offline, adds its own.
    readme = Path.join(josh, "decisions/README.md")

    File.write!(
      readme,
      File.read!(readme) <> "| 2026-12-19 | [Josh's](2026-12-19-josh.md) | global | proposed |\n"
    )

    sh!(josh, ["commit", "--quiet", "-am", "docs(decisions): josh"])
    sh!(josh, ["push", "--quiet", "origin", "main"])

    offline!(cfg)
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "fio's own"})
    Mirror.sync()
    online!(cfg)
    Mirror.sync()

    assert get!(e["id"])["mirror"]["state"] == "pushed"
    pull!(josh)
    text = File.read!(readme)
    assert text =~ "[Josh's]"
    assert text =~ "[fio's own]"
  end

  test "an adopted file is no longer written", %{josh: josh} do
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "One owner per repo"})
    Mirror.sync()
    path = get!(e["id"])["mirror"]["path"]

    pull!(josh)
    file = Path.join(josh, path)
    File.write!(file, String.replace(File.read!(file), "status: proposed", "status: adopted"))
    sh!(josh, ["commit", "--quiet", "-am", "docs(decisions): adopt"])
    sh!(josh, ["push", "--quiet", "origin", "main"])

    Mirror.sync()
    assert get!(e["id"])["mirror"]["file_status"] == "adopted"

    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Two owners per repo"})
    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "One owner per repo"
    assert mirror_events("mirror_dropped") != []
  end

  test "a failed push stays committed, is reported once and is pushed later", %{josh: josh} do
    cfg = Mirror.config()
    offline!(cfg)

    e = put!(%{"scope" => "node", "kind" => "plan", "text" => "Mirror first, then search"})
    Mirror.sync()
    Mirror.sync()
    assert get!(e["id"])["mirror"]["state"] == "committed"
    assert length(mirror_events("mirror_sync_failed")) == 1

    online!(cfg)
    Mirror.sync()
    assert get!(e["id"])["mirror"]["state"] == "pushed"
    pull!(josh)
    assert File.exists?(Path.join(josh, get!(e["id"])["mirror"]["path"]))
  end

  test "without a repository nothing mirrors" do
    Application.delete_env(:fio, Mirror)
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "No repo here"})
    assert get!(e["id"])["mirror"] == nil
    assert Mirror.sync() == %{enabled: false}
  end

  defp josh_commit!(josh, message) do
    sh!(josh, ["add", "-A"])
    sh!(josh, ["commit", "--quiet", "-m", message])
    sh!(josh, ["push", "--quiet", "origin", "main"])
  end

  defp mirrored!(text, kind \\ "decision") do
    e = put!(%{"scope" => "node", "kind" => kind, "text" => text})
    Mirror.sync()
    {e, get!(e["id"])["mirror"]["path"]}
  end

  test "an edit to an adopted file is not imported", %{josh: josh} do
    {e, path} = mirrored!("Adopted then edited")
    pull!(josh)
    file = Path.join(josh, path)

    File.write!(
      file,
      file
      |> File.read!()
      |> String.replace("status: proposed", "status: adopted")
      |> String.replace("Adopted then edited\n", "Adopted then edited\n\nJosh's own wording.\n")
    )

    josh_commit!(josh, "docs(decisions): adopt and edit")
    Mirror.sync()
    got = get!(e["id"])
    assert got["revision"] == 1
    assert got["mirror"]["file_status"] == "adopted"
    refute got["text"] =~ "Josh's own wording"
  end

  test "a decision file without a Decision heading fio can find is not rewritten", %{josh: josh} do
    {e, path} = mirrored!("Heading renamed")
    pull!(josh)
    file = Path.join(josh, path)
    File.write!(file, String.replace(File.read!(file), "## Decision\n", "## Decision ##\n"))
    josh_commit!(josh, "docs(decisions): odd heading")
    Mirror.sync()

    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Heading renamed\n\nfio's edit"})
    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "## Decision ##"
    refute File.read!(file) =~ "fio's edit"
    assert get!(e["id"])["mirror"]["error"] =~ "no Decision section"
  end

  test "a file a merge commit itself adds is not pushed", %{josh: josh} do
    cfg = Mirror.config()
    mirrored!("Merge scan")
    sh!(cfg.path, ["checkout", "--quiet", "-b", "side"])
    sh!(cfg.path, ["commit", "--quiet", "--allow-empty", "-m", "side"])
    sh!(cfg.path, ["checkout", "--quiet", "main"])
    sh!(cfg.path, ["merge", "--quiet", "--no-ff", "--no-commit", "side"])
    File.write!(Path.join(cfg.path, "foreign.md"), "x")
    sh!(cfg.path, ["add", "foreign.md"])
    sh!(cfg.path, ["commit", "--quiet", "-m", "merge"])
    head = String.trim(sh!(cfg.path, ["rev-parse", "HEAD"]))
    Fio.Repo.update_all(Fio.Context.Mirror.Clone, set: [head: head])
    # The rebase flattens the merge (and drops what it alone added); the
    # range scan lists merge paths too (-m) in case one survives.
    Mirror.sync()
    pull!(josh)
    refute File.exists?(Path.join(josh, "foreign.md"))
  end

  test "an entry that changed section gets no index row in its new section", %{josh: josh} do
    cfg = Mirror.config()
    offline!(cfg)
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "Section mover"})
    Mirror.sync()
    put!(%{"id" => e["id"], "kind" => "note", "text" => "Section mover"})
    online!(cfg)
    Mirror.sync()
    pull!(josh)
    refute File.read!(Path.join(josh, "notes/README.md")) =~ "Section mover"
    refute File.read!(Path.join(josh, "decisions/README.md")) =~ "Section mover"
  end

  test "a FIFO at a destination is refused without being read", %{fio: fio} do
    path = "decisions/#{Date.to_iso8601(Date.utc_today())}-fifo-target.md"
    {_, 0} = System.cmd("mkfifo", [Path.join(fio, path)])
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "Fifo target"})
    task = Task.async(fn -> Mirror.sync() end)
    assert Task.yield(task, 10_000), "sync blocked on the FIFO"
    refute get!(e["id"])["mirror"]["path"] == path
  end

  test "context_changes snapshots carry the mirror field" do
    {e, _} = mirrored!("In the snapshot")
    %{"snapshot" => snap} = payload!(call_tool("context_changes", %{}))
    assert %{"mirror" => %{"state" => "pushed"}} = Enum.find(snap, &(&1["id"] == e["id"]))
  end

  test "a node topic with several path components is refused", %{fio: fio} do
    Application.put_env(:fio, Mirror, path: fio, node_topic: "a/b")
    assert %{error: "refused: node_topic must be one path component" <> _} = Mirror.sync()
  end

  test "a clone inside another checkout is refused", %{fio: fio} do
    sub = Path.join(fio, "nested")
    File.mkdir_p!(sub)
    Application.put_env(:fio, Mirror, path: sub)
    assert %{error: "refused: " <> why} = Mirror.sync()
    assert why =~ "inside another checkout"
  end

  test "an untracked file at a destination is not committed", %{fio: fio} do
    File.write!(Path.join(fio, "decisions/2026-12-20-untracked-target.md"), "someone's draft")
    path = "decisions/#{Date.to_iso8601(Date.utc_today())}-untracked-target.md"
    File.write!(Path.join(fio, path), "someone's draft")
    e = put!(%{"scope" => "node", "kind" => "decision", "text" => "Untracked target"})
    Mirror.sync()
    # A different name is chosen, since that one is taken; the draft is untouched.
    m = get!(e["id"])["mirror"]
    refute m["path"] == path
    assert File.read!(Path.join(fio, path)) == "someone's draft"
    refute sh!(fio, ["log", "--format=%s", "--all", "--", path]) =~ "docs"
  end

  test "an entry that stops qualifying before the push is left out of the pushed commits", %{
    josh: josh
  } do
    cfg = Mirror.config()
    topic = owner!("topic")
    admin = %{"access" => "admin", "principal" => ""}
    keep = put!(%{"scope" => "node", "kind" => "fact", "text" => "Still mirrored"})

    offline!(cfg)

    {:ok, %{"entry" => e}} =
      Fio.Context.put(
        %{
          "scope" => "owner",
          "scope_id" => topic,
          "kind" => "fact",
          "text" => "Not for the repo after all"
        },
        admin
      )

    Mirror.sync()
    assert get!(e["id"])["mirror"]["state"] == "committed"

    import Ecto.Query
    Fio.Repo.update_all(from(o in Fio.Owners.Owner, where: o.name == ^topic), set: [kind: "repo"])
    online!(cfg)
    Mirror.sync()

    pull!(josh)
    assert get!(keep["id"])["mirror"]["state"] == "pushed"
    assert get!(e["id"])["mirror"]["error"] =~ "no longer mirrors"
    refute sh!(josh, ["log", "-p"]) =~ "Not for the repo after all"
  end

  test "a clone pointed at another repository is refused", %{remote: remote} do
    cfg = Mirror.config()
    mirrored!("Bound to its repository")
    other = remote <> "-copy.git"
    sh!(Path.dirname(remote), ["clone", "--quiet", "--bare", remote, other])
    sh!(cfg.path, ["config", "remote.origin.url", other])
    assert %{error: "refused: the clone was set up for " <> _} = Mirror.sync()
  end

  test "an insteadOf rewrite of the configured url is refused" do
    cfg = Mirror.config()
    mirrored!("No rewrites")
    sh!(cfg.path, ["config", "url./elsewhere/.insteadOf", Path.dirname(cfg.path)])
    assert %{error: "refused: an insteadOf or pushInsteadOf rule rewrites " <> _} = Mirror.sync()
  end

  test "a file touched by any outgoing commit is checked, not only the tip's change" do
    cfg = Mirror.config()
    mirrored!("Range check")
    # Commits that add and then remove a foreign file, recorded as fio's.
    File.write!(Path.join(cfg.path, "foreign.md"), "x")
    sh!(cfg.path, ["add", "foreign.md"])
    sh!(cfg.path, ["commit", "--quiet", "-m", "add"])
    sh!(cfg.path, ["rm", "--quiet", "foreign.md"])
    sh!(cfg.path, ["commit", "--quiet", "-m", "remove"])
    head = String.trim(sh!(cfg.path, ["rev-parse", "HEAD"]))

    Fio.Repo.update_all(Fio.Context.Mirror.Clone, set: [head: head])
    assert %{pushed: {:error, "the outgoing commits change foreign.md" <> _}} = Mirror.sync()
  end

  test "duplicate top-level status keys count as not writable" do
    quoted =
      "---\ntitle: x\nstatus: proposed\n\"status\": adopted\n---\n# x\n\n## Decision\n\ny\n"

    refute Fio.Context.Mirror.File.parse(quoted, "decision").status in ["proposed", "adopted"]

    content = "---\ntitle: x\nstatus: proposed\nstatus: adopted\n---\n# x\n\n## Decision\n\ny\n"
    refute Fio.Context.Mirror.File.parse(content, "decision").status in ["proposed", "adopted"]
  end

  test "a nested status does not count as the file's" do
    content =
      "---\ntitle: x\nstatus: adopted\nmeta:\n  status: proposed\n---\n# x\n\n## Decision\n\ny\n"

    assert Fio.Context.Mirror.File.parse(content, "decision").status == "adopted"
  end

  test "a heading inside the text does not cut it on read back" do
    {e, path} = mirrored!("Use tags\n\n## Details\n\nTags are cheap.")
    Mirror.sync()
    entry = get!(e["id"])
    assert entry["revision"] == 1

    assert File.read!(Path.join(Mirror.config().path, path)) =~
             "## Details\n\nTags are cheap.\n\n## Consequences"
  end

  test "a symlink in the repository is never followed", %{josh: josh} do
    {e, path} = mirrored!("Keep links out")
    pull!(josh)
    outside = Path.join(Path.dirname(josh), "outside.md")
    File.write!(outside, "---\nstatus: proposed\n---\n# x\n\n## Decision\n\nstolen\n")
    File.rm!(Path.join(josh, path))
    File.ln_s!(outside, Path.join(josh, path))
    josh_commit!(josh, "docs: link")

    Mirror.sync()
    entry = get!(e["id"])
    assert entry["text"] == "Keep links out"
    assert entry["mirror"]["error"] =~ "symlink"

    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Keep links out, still"})
    Mirror.sync()
    assert File.read!(outside) =~ "stolen"
  end

  test "a repository edit carrying a context key is refused", %{josh: josh} do
    {e, path} = mirrored!("No keys")
    key = Keys.issue("owner", "nobody")
    pull!(josh)
    file = Path.join(josh, path)
    File.write!(file, String.replace(File.read!(file), "\nNo keys\n", "\nNo keys #{key}\n"))
    josh_commit!(josh, "docs: key")

    Mirror.sync()
    assert get!(e["id"])["text"] == "No keys"
    assert mirror_events("mirror_edit_refused") != []
  end

  test "a clone with commits or staged changes fio did not make is not synced" do
    cfg = Mirror.config()
    {e, _path} = mirrored!("Only fio commits here")
    File.write!(Path.join(cfg.path, "stray.md"), "x")
    sh!(cfg.path, ["add", "stray.md"])

    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Only fio commits here, really"})
    assert %{error: "refused: the clone has changes" <> _} = Mirror.sync()

    sh!(cfg.path, ["commit", "--quiet", "-m", "someone else"])
    assert %{error: "refused: the clone has commits fio did not make" <> _} = Mirror.sync()
    assert get!(e["id"])["mirror"]["state"] == "pending"
    assert mirror_events("mirror_sync_failed") != []
  end

  test "an edit to a file adopted upstream meanwhile is dropped from the pushed history", %{
    josh: josh
  } do
    cfg = Mirror.config()
    {e, path} = mirrored!("Adopt me")

    offline!(cfg)
    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Adopt me\n\nchanged by fio"})
    Mirror.sync()
    online!(cfg)

    pull!(josh)
    file = Path.join(josh, path)
    File.write!(file, String.replace(File.read!(file), "status: proposed", "status: adopted"))
    josh_commit!(josh, "docs(decisions): adopt")

    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "status: adopted"
    # fio's edit is not in the pushed history at all.
    refute sh!(josh, ["log", "--format=%s", "--", path]) =~ "update"
    refute sh!(josh, ["log", "-p", "--", path]) =~ "changed by fio"
    refute File.read!(file) =~ "changed by fio"
    assert mirror_events("mirror_dropped") != []
  end

  test "an entry that moves to another section stops being written" do
    {e, path} = mirrored!("Was a decision")
    put!(%{"id" => e["id"], "kind" => "fact", "text" => "Now a fact"})
    Mirror.sync()
    m = get!(e["id"])["mirror"]
    assert m["path"] == path
    assert m["error"] =~ "no longer mirrors"
    refute File.read!(Path.join(Mirror.config().path, path)) =~ "Now a fact"
  end

  test "a first write finds the file it already made for the entry" do
    {e, path} = mirrored!("Write once")
    import Ecto.Query
    id = String.split(e["id"], "/") |> List.last()

    Fio.Repo.update_all(from(r in Row, where: r.entry_id == ^id),
      set: [path: nil, state: "pending", revision: 0]
    )

    Mirror.sync()
    assert get!(e["id"])["mirror"]["path"] == path
    refute File.exists?(Path.join(Mirror.config().path, String.replace(path, ".md", "-2.md")))
  end

  test "a file without a status, or with front matter of its own, is handled as the repository has it",
       %{josh: josh} do
    {e, path} = mirrored!("Front matter")
    pull!(josh)
    file = Path.join(josh, path)

    File.write!(
      file,
      String.replace(File.read!(file), "status: proposed\n", "status: proposed\nsource: josh\n")
    )

    josh_commit!(josh, "docs: source")
    Mirror.sync()

    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Front matter, kept"})
    Mirror.sync()
    pull!(josh)
    assert File.read!(file) =~ "source: josh"
    assert File.read!(file) =~ "Front matter, kept"

    File.write!(file, String.replace(File.read!(file), "status: proposed\n", ""))
    josh_commit!(josh, "docs: no status")
    Mirror.sync()
    put!(%{"id" => e["id"], "kind" => "decision", "text" => "Front matter, again"})
    Mirror.sync()
    pull!(josh)
    refute File.read!(file) =~ "again"
  end
end
