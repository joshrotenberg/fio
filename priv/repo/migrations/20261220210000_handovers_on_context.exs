defmodule Fio.Repo.Migrations.HandoversOnContext do
  use Ecto.Migration

  # Owner handover notes move to Context (kind note, owner scope, marked as
  # a handover so briefs leave them out). The handovers row keeps the
  # delivery state and the entry id. Agent-scope notes stay in handovers.
  def up do
    alter table(:context_entries) do
      add :handover, :boolean, null: false, default: false
    end

    # Change rows carry the flag too, so the feed can hide a note from the
    # owner's tasks as the entries' reads do.
    alter table(:context_changes) do
      add :handover, :boolean, null: false, default: false
    end

    alter table(:handovers) do
      add :entry_id, :string
    end

    # Moved rows are changes as of now, so a prune right after the upgrade
    # does not invalidate a cursor taken before it.
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    execute("""
    INSERT INTO context_entries
      (id, scope, scope_id, parent, kind, text, author, revision, inserted_at, updated_at, handover)
    SELECT 'ctx_h' || printf('%07d', id), 'owner', subject, NULL, 'note', note, written_by, 1,
           inserted_at, inserted_at, 1
    FROM handovers WHERE scope = 'owner' AND entry_id IS NULL
    """)

    execute("""
    INSERT INTO context_changes
      (entry_id, revision, scope, scope_id, parent, kind, text, author, at, handover)
    SELECT 'ctx_h' || printf('%07d', id), 1, 'owner', subject, NULL, 'note', note, written_by,
           '#{now}', 1
    FROM handovers WHERE scope = 'owner' AND entry_id IS NULL ORDER BY id
    """)

    execute("""
    UPDATE handovers SET entry_id = 'ctx_h' || printf('%07d', id), note = ''
    WHERE scope = 'owner' AND entry_id IS NULL
    """)
  end

  def down do
    execute("""
    UPDATE handovers SET note = (SELECT text FROM context_entries e WHERE e.id = handovers.entry_id)
    WHERE entry_id IS NOT NULL
    """)

    execute(
      "DELETE FROM context_changes WHERE entry_id IN (SELECT id FROM context_entries WHERE handover = 1)"
    )

    execute("DELETE FROM context_entries WHERE handover = 1")

    alter table(:context_changes) do
      remove :handover
    end

    alter table(:handovers) do
      remove :entry_id
    end

    alter table(:context_entries) do
      remove :handover
    end
  end
end
