import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { tagsFor } from "./tags.ts";

/**
 * Everything fio learns, in one table with a full-text index: notes and research it writes,
 * job reports, conversation messages, and summaries of the conversation's earlier part. The
 * capo searches it as a tool and before every turn; notes are also files on disk. A research
 * record is the current revision of a research document, which mirrors itself (research.ts),
 * and a profile record is the current text of a repo's profile (repoprofile.ts).
 */

export const RECORD_KINDS = [
  "note",
  "research",
  "summary",
  "job_report",
  "message",
  "profile",
] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export type Record = {
  id: string;
  kind: RecordKind;
  project: string;
  title: string;
  text: string;
  tags: string[];
  /** Where it came from: a job id, a message id, the message id a summary runs up to. */
  source: string;
  created_at: number;
  updated_at: number;
};

export type Hit = Record & { snippet: string; rank: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS records_kind ON records (kind, created_at);
CREATE INDEX IF NOT EXISTS records_source ON records (source);
CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
  title, text, tags, content='records', content_rowid='rowid', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
  INSERT INTO records_fts(rowid, title, text, tags) VALUES (new.rowid, new.title, new.text, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, title, text, tags) VALUES ('delete', old.rowid, old.title, old.text, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, title, text, tags) VALUES ('delete', old.rowid, old.title, old.text, old.tags);
  INSERT INTO records_fts(rowid, title, text, tags) VALUES (new.rowid, new.title, new.text, new.tags);
END;
`;

type Row = Omit<Record, "tags"> & { tags: string };

export type RecordInput = {
  kind: RecordKind;
  project?: string;
  title: string;
  text: string;
  tags?: string[];
  source?: string;
};

/** Words only, joined with OR, so a question never reaches FTS as syntax. */
export function searchQuery(text: string): string {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{1,}/gu) ?? [])]
    .filter((w) => !STOP.has(w))
    .slice(0, 24);
  return words.map((w) => `"${w.replace(/"/g, "")}"`).join(" OR ");
}

const STOP = new Set(
  "the a an and or of to in on for with is are was were be been it its this that these those i you we they he she my our your what which who how when where why do does did can could should would will just about from as at by not no yes".split(
    " ",
  ),
);

export class RecordStore {
  private db: DatabaseSync;
  private notesDir: string | null;

  constructor(db: DatabaseSync, o: { notesDir?: string } = {}) {
    this.db = db;
    this.db.exec(SCHEMA);
    this.notesDir = o.notesDir ?? null;
    if (this.notesDir) mkdirSync(this.notesDir, { recursive: true });
  }

  add(input: RecordInput, now = Date.now()): Record {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO records (id, kind, project, title, text, tags, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.project ?? "",
        input.title,
        input.text,
        JSON.stringify(input.tags ?? []),
        input.source ?? "",
        now,
        now,
      );
    const r = this.get(id) as Record;
    this.writeFile(r);
    return r;
  }

  update(
    id: string,
    patch: Partial<Pick<Record, "title" | "text" | "tags" | "project">>,
    now = Date.now(),
  ): Record | undefined {
    const r = this.get(id);
    if (!r) return undefined;
    const next = { ...r, ...patch, updated_at: now };
    // Keep caller-supplied tags separate from the derived vocabulary assignments.
    const supplied =
      patch.tags ??
      JSON.parse(
        (this.db.prepare("SELECT tags FROM records WHERE id = ?").get(r.id) as { tags: string })
          .tags,
      );
    this.db
      .prepare(
        "UPDATE records SET title = ?, text = ?, tags = ?, project = ?, updated_at = ? WHERE id = ?",
      )
      .run(next.title, next.text, JSON.stringify(supplied), next.project, now, r.id);
    const updated = this.get(r.id);
    if (updated) this.writeFile(updated);
    return updated;
  }

  remove(id: string): boolean {
    const r = this.get(id);
    if (!r) return false;
    this.db.prepare("DELETE FROM records WHERE id = ?").run(id);
    if (this.notesDir && r.kind === "note") rmSync(this.filePath(r), { force: true });
    return true;
  }

  get(id: string): Record | undefined {
    const row = this.db
      .prepare("SELECT * FROM records WHERE id = ? OR id LIKE ?")
      .get(id, `${id}%`) as Row | undefined;
    return row ? fromRow(row, this.db) : undefined;
  }

  list(o: { kind?: RecordKind; project?: string; limit?: number } = {}): Record[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.kind) {
      where.push("kind = ?");
      args.push(o.kind);
    }
    if (o.project) {
      where.push("project = ?");
      args.push(o.project);
    }
    const sql = `SELECT * FROM records ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.limit ?? 50) as Row[]).map((r) =>
      fromRow(r, this.db),
    );
  }

  /** The newest record of a kind, for the current summary. */
  latest(kind: RecordKind): Record | undefined {
    const row = this.db
      .prepare("SELECT * FROM records WHERE kind = ? ORDER BY created_at DESC LIMIT 1")
      .get(kind) as Row | undefined;
    return row ? fromRow(row, this.db) : undefined;
  }

  /** Does a record from this source exist already (a job, a message)? */
  has(source: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM records WHERE source = ? LIMIT 1").get(source));
  }

  search(text: string, o: { kind?: RecordKind; project?: string; limit?: number } = {}): Hit[] {
    const q = searchQuery(text);
    if (!q) return [];
    const where = ["records_fts MATCH ?"];
    const args: (string | number)[] = [q];
    if (o.kind) {
      where.push("r.kind = ?");
      args.push(o.kind);
    }
    if (o.project) {
      where.push("r.project = ?");
      args.push(o.project);
    }
    const rows = this.db
      .prepare(
        `SELECT r.*, bm25(records_fts, 4.0, 1.0, 2.0) AS rank,
                snippet(records_fts, 1, '[', ']', ' ... ', 24) AS snippet
         FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
         WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ?`,
      )
      .all(...args, o.limit ?? 10) as (Row & { rank: number; snippet: string })[];
    return rows.map((row) => ({ ...fromRow(row, this.db), rank: row.rank, snippet: row.snippet }));
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n;
  }

  filePath(r: Record): string {
    const slug =
      r.title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "note";
    return join(this.notesDir ?? "", `${slug}-${r.id.slice(0, 8)}.md`);
  }

  private writeFile(r: Record) {
    if (!this.notesDir || r.kind !== "note") return;
    const head = [
      `# ${r.title}`,
      "",
      `kind: ${r.kind}${r.project ? `  project: ${r.project}` : ""}${r.tags.length ? `  tags: ${r.tags.join(", ")}` : ""}`,
      `updated: ${new Date(r.updated_at).toISOString()}`,
      "",
    ];
    writeFileSync(this.filePath(r), `${[...head, r.text.trim(), ""].join("\n")}`);
  }
}

function fromRow(r: Row, db: DatabaseSync): Record {
  return { ...r, tags: tagsFor(db, `record:${r.id}`) ?? JSON.parse(r.tags) };
}
