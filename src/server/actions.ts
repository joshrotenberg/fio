import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/**
 * Writes behind confirmation. A tool proposes an action; nothing happens until the person
 * confirms it, and the confirmation is a row here before the write runs.
 */

export const ACTION_STATUSES = ["proposed", "done", "failed", "dismissed"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export const FileIssue = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  title: z.string().trim().min(1).max(200),
  body: z.string().default(""),
  labels: z.array(z.string()).default([]),
});

export const PullRef = z.object({
  repo: z.string(),
  number: z.number().int().positive(),
  sha: z.string().default(""),
});

export const ACTION_KINDS = {
  file_issue: FileIssue,
  ready_pr: PullRef,
  merge_pr: PullRef,
} as const;
export type ActionKind = keyof typeof ACTION_KINDS;

export type Action = {
  id: string;
  kind: ActionKind;
  input: Record<string, unknown>;
  /** One line for the card. */
  summary: string;
  status: ActionStatus;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: number;
  resolved_at: number | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  input TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
`;

type Row = Omit<Action, "input" | "result"> & { input: string; result: string | null };

export class ActionStore {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(SCHEMA);
  }

  propose(
    kind: ActionKind,
    input: Record<string, unknown>,
    summary: string,
    now = Date.now(),
  ): Action {
    const parsed = ACTION_KINDS[kind].parse(input);
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO pending_actions (id, kind, input, summary, status, created_at) VALUES (?, ?, ?, ?, 'proposed', ?)",
      )
      .run(id, kind, JSON.stringify(parsed), summary, now);
    return this.get(id) as Action;
  }

  get(id: string): Action | undefined {
    const r = this.db.prepare("SELECT * FROM pending_actions WHERE id = ?").get(id) as
      | Row
      | undefined;
    return r ? fromRow(r) : undefined;
  }

  list(status?: ActionStatus, limit = 50): Action[] {
    const rows = (
      status
        ? this.db
            .prepare(
              "SELECT * FROM pending_actions WHERE status = ? ORDER BY created_at DESC LIMIT ?",
            )
            .all(status, limit)
        : this.db
            .prepare("SELECT * FROM pending_actions ORDER BY created_at DESC LIMIT ?")
            .all(limit)
    ) as Row[];
    return rows.map(fromRow);
  }

  /** Run a proposed action through `perform`; the row records what happened either way. */
  async confirm(
    id: string,
    perform: (a: Action) => Promise<Record<string, unknown>>,
  ): Promise<Action | undefined> {
    const a = this.get(id);
    if (a?.status !== "proposed") return a;
    try {
      const result = await perform(a);
      this.db
        .prepare(
          "UPDATE pending_actions SET status = 'done', result = ?, resolved_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(result), Date.now(), id);
    } catch (e) {
      this.db
        .prepare(
          "UPDATE pending_actions SET status = 'failed', error = ?, resolved_at = ? WHERE id = ?",
        )
        .run(e instanceof Error ? e.message : String(e), Date.now(), id);
    }
    return this.get(id);
  }

  dismiss(id: string): Action | undefined {
    this.db
      .prepare(
        "UPDATE pending_actions SET status = 'dismissed', resolved_at = ? WHERE id = ? AND status = 'proposed'",
      )
      .run(Date.now(), id);
    return this.get(id);
  }
}

function fromRow(r: Row): Action {
  return { ...r, input: JSON.parse(r.input), result: r.result ? JSON.parse(r.result) : null };
}
