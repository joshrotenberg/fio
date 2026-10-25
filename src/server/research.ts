import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type ResearchDocument,
  ResearchName,
  type ResearchRevision,
  type ResearchStatus,
  researchSlug,
} from "../shared/research.ts";
import type { RecordStore } from "./records.ts";

/**
 * Research documents: one per question, with a stable name, a status, links, and revisions.
 * Only the current revision lives in `records`, so search and pre-turn retrieval see one entry
 * per question; every revision stays in `research_revisions` and in the Markdown mirror.
 * See docs/research.md.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS research (
  name TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  superseded_by TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '[]',
  record_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_status ON research (status, updated_at);
CREATE TABLE IF NOT EXISTS research_revisions (
  research_name TEXT NOT NULL,
  n INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  text TEXT NOT NULL,
  job_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (research_name, n)
);
`;

type Row = Omit<ResearchDocument, "links" | "revisions" | "status"> & {
  status: string;
  links: string;
  revisions: number;
};

const SELECT = `SELECT r.*, (SELECT COUNT(*) FROM research_revisions v WHERE v.research_name = r.name) AS revisions
  FROM research r`;

const LINK = /^[\w.-]+\/[\w.-]+#[1-9]\d{0,9}$/;

/** Issue and PR references in text, as `owner/name#N`. */
export function researchLinks(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/([1-9]\d{0,9})\b/gi,
  ))
    found.push(`${m[1]}#${m[2]}`);
  for (const m of text.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})\b/g))
    found.push(`${m[1]}#${m[2]}`);
  return [...new Set(found.map((l) => l.toLowerCase()))];
}

export type ResearchWrite = {
  /** The document's name; derived from the question when absent. */
  name?: string;
  question: string;
  project?: string;
  text: string;
  /** The question or follow-up that produced this revision; the question by default. */
  prompt?: string;
  job_id?: string;
  tags?: string[];
};

export class ResearchStore {
  private db: DatabaseSync;
  private records: RecordStore;
  private dir: string | null;

  constructor(db: DatabaseSync, records: RecordStore, o: { dir?: string } = {}) {
    this.db = db;
    this.records = records;
    this.db.exec(SCHEMA);
    this.dir = o.dir ?? null;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    this.migrate();
  }

  /** A new open question with no revision yet. */
  create(
    input: { name?: string; question: string; project?: string },
    now = Date.now(),
  ): ResearchDocument {
    const name = input.name ?? this.freeName(researchSlug(input.question));
    ResearchName.parse(name);
    if (this.get(name)) throw new Error(`research ${name} exists`);
    this.db
      .prepare(
        `INSERT INTO research (name, question, project, status, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?)`,
      )
      .run(name, input.question, input.project ?? "", now, now);
    const doc = this.get(name) as ResearchDocument;
    this.mirror(doc);
    return doc;
  }

  get(name: string): ResearchDocument | undefined {
    const row = this.db.prepare(`${SELECT} WHERE r.name = ?`).get(name) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** Revisions, oldest first. */
  revisions(name: string): ResearchRevision[] {
    return this.db
      .prepare("SELECT * FROM research_revisions WHERE research_name = ? ORDER BY n")
      .all(name) as ResearchRevision[];
  }

  current(name: string): ResearchRevision | undefined {
    return this.db
      .prepare("SELECT * FROM research_revisions WHERE research_name = ? ORDER BY n DESC LIMIT 1")
      .get(name) as ResearchRevision | undefined;
  }

  /**
   * Add a revision to a document, creating it when the name is new. The text replaces the
   * current one in the records index, the status becomes answered, and references in the
   * text join the links.
   */
  write(input: ResearchWrite, now = Date.now()): { document: ResearchDocument; revision: number } {
    const name = input.name ?? researchSlug(input.question);
    const existing = this.get(name) ?? this.create({ ...input, name }, now);
    const n = existing.revisions + 1;
    this.db
      .prepare(
        `INSERT INTO research_revisions (research_name, n, prompt, text, job_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(name, n, input.prompt ?? existing.question, input.text, input.job_id ?? "", now);
    const tags = input.tags?.length ? { tags: input.tags } : {};
    const recordId =
      (existing.record_id &&
        this.records.update(existing.record_id, { text: input.text, ...tags }, now)?.id) ||
      this.records.add(
        {
          kind: "research",
          project: existing.project,
          title: existing.question,
          text: input.text,
          tags: input.tags,
          source: `research:${name}`,
        },
        now,
      ).id;
    const links = [...new Set([...existing.links, ...researchLinks(input.text)])];
    this.db
      .prepare(
        `UPDATE research SET status = 'answered', superseded_by = '', links = ?, record_id = ?,
           updated_at = ? WHERE name = ?`,
      )
      .run(JSON.stringify(links), recordId, now, name);
    const document = this.get(name) as ResearchDocument;
    this.mirror(document);
    this.mirrorRevision(document, this.current(name) as ResearchRevision);
    return { document, revision: n };
  }

  /** Reopen, mark answered, or mark superseded by another document. */
  setStatus(
    name: string,
    status: ResearchStatus,
    supersededBy = "",
    now = Date.now(),
  ): ResearchDocument {
    const doc = this.get(name);
    if (!doc) throw new Error(`no research ${name}`);
    if (status === "answered" && !doc.revisions)
      throw new Error(`research ${name} has no revision to count as an answer`);
    if (status === "superseded") {
      if (!supersededBy) throw new Error("superseded needs superseded_by");
      if (supersededBy === name) throw new Error("a document cannot supersede itself");
      if (!this.get(supersededBy)) throw new Error(`no research ${supersededBy}`);
    }
    this.db
      .prepare("UPDATE research SET status = ?, superseded_by = ?, updated_at = ? WHERE name = ?")
      .run(status, status === "superseded" ? supersededBy : "", now, name);
    const next = this.get(name) as ResearchDocument;
    this.mirror(next);
    return next;
  }

  /** Add issue or PR references (`owner/name#N` or GitHub URLs) to a document. */
  link(name: string, refs: string[], now = Date.now()): ResearchDocument {
    const doc = this.get(name);
    if (!doc) throw new Error(`no research ${name}`);
    const added = refs.flatMap((r) => (LINK.test(r) ? [r.toLowerCase()] : researchLinks(r)));
    const bad = refs.filter((r) => !LINK.test(r) && !researchLinks(r).length);
    if (bad.length) throw new Error(`not an issue or PR reference: ${bad.join(", ")}`);
    this.db
      .prepare("UPDATE research SET links = ?, updated_at = ? WHERE name = ?")
      .run(JSON.stringify([...new Set([...doc.links, ...added])]), now, name);
    const next = this.get(name) as ResearchDocument;
    this.mirror(next);
    return next;
  }

  /**
   * Documents, open questions first, then the most recently updated. `q` matches the current
   * revision through the records index, and the question itself.
   */
  list(
    o: { status?: ResearchStatus; project?: string; q?: string; limit?: number } = {},
  ): ResearchDocument[] {
    const where: string[] = [];
    const args: string[] = [];
    if (o.status) {
      where.push("r.status = ?");
      args.push(o.status);
    }
    if (o.project) {
      where.push("r.project = ?");
      args.push(o.project);
    }
    if (o.q?.trim()) {
      const ids = this.records
        .search(o.q, { kind: "research", project: o.project, limit: 100 })
        .map((h) => h.id);
      where.push(
        `(r.question LIKE ? ESCAPE '\\' OR r.record_id IN (${ids.map(() => "?").join(",")}))`,
      );
      args.push(`%${o.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`, ...ids);
    }
    const sql = `${SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, r.updated_at DESC
      LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.limit ?? 50) as Row[]).map(fromRow);
  }

  /** The mirror's path for a document, or for one revision of it. */
  filePath(name: string, n?: number): string {
    return n ? join(this.dir ?? "", name, `${n}.md`) : join(this.dir ?? "", `${name}.md`);
  }

  /** Existing `research` records become documents with one revision each, once. */
  private migrate() {
    const rows = this.db
      .prepare(
        `SELECT id FROM records WHERE kind = 'research'
           AND id NOT IN (SELECT record_id FROM research) ORDER BY created_at`,
      )
      .all() as { id: string }[];
    for (const { id } of rows) {
      const r = this.records.get(id);
      if (!r) continue;
      const name = this.freeName(researchSlug(r.title));
      this.db
        .prepare(
          `INSERT INTO research (name, question, project, status, links, record_id, created_at, updated_at)
           VALUES (?, ?, ?, 'answered', ?, ?, ?, ?)`,
        )
        .run(
          name,
          r.title,
          r.project,
          JSON.stringify(researchLinks(r.text)),
          r.id,
          r.created_at,
          r.updated_at,
        );
      this.db
        .prepare(
          `INSERT INTO research_revisions (research_name, n, prompt, text, job_id, created_at)
           VALUES (?, 1, ?, ?, ?, ?)`,
        )
        .run(
          name,
          r.title,
          r.text,
          r.source.startsWith("job:") ? r.source.slice(4) : "",
          r.updated_at,
        );
      const doc = this.get(name) as ResearchDocument;
      this.mirror(doc);
      this.mirrorRevision(doc, this.current(name) as ResearchRevision);
    }
  }

  private freeName(base: string): string {
    let name = base;
    for (let i = 2; this.get(name); i++) name = `${base.slice(0, 56)}-${i}`;
    return name;
  }

  private mirror(doc: ResearchDocument) {
    if (!this.dir) return;
    const revisions = this.revisions(doc.name);
    const current = revisions.at(-1);
    const head = [
      `# ${doc.question}`,
      "",
      `name: ${doc.name}  status: ${doc.status}${doc.project ? `  project: ${doc.project}` : ""}`,
      ...(doc.superseded_by ? [`superseded by: ${doc.superseded_by}`] : []),
      ...(doc.links.length ? [`links: ${doc.links.join(", ")}`] : []),
      `updated: ${new Date(doc.updated_at).toISOString()}`,
      "",
      ...(revisions.length
        ? [
            "Revisions:",
            "",
            ...revisions
              .slice()
              .reverse()
              .map(
                (v) =>
                  `- ${v.n}, ${new Date(v.created_at).toISOString()}${v.job_id ? `, job ${v.job_id.slice(0, 8)}` : ""}: ${oneLine(v.prompt)}`,
              ),
            "",
          ]
        : ["No revision yet.", ""]),
    ];
    writeFileSync(
      this.filePath(doc.name),
      [...head, ...(current ? [current.text.trim(), ""] : [])].join("\n"),
    );
  }

  /** Revisions never change once written, so each file is written once. */
  private mirrorRevision(doc: ResearchDocument, v: ResearchRevision) {
    if (!this.dir) return;
    mkdirSync(join(this.dir, doc.name), { recursive: true });
    writeFileSync(
      this.filePath(doc.name, v.n),
      [
        `# ${doc.question}`,
        "",
        `revision: ${v.n}  written: ${new Date(v.created_at).toISOString()}${v.job_id ? `  job: ${v.job_id}` : ""}`,
        `prompt: ${oneLine(v.prompt)}`,
        "",
        v.text.trim(),
        "",
      ].join("\n"),
    );
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function fromRow(r: Row): ResearchDocument {
  return {
    ...r,
    status: r.status as ResearchStatus,
    links: JSON.parse(r.links),
    revisions: Number(r.revisions),
  };
}
