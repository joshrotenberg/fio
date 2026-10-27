import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Profile } from "../shared/jobs.ts";
import { StartResearch } from "../shared/research.ts";
import { SETTING_KEYS, type SettingKey } from "../shared/settings.ts";

/**
 * Writes behind confirmation. A tool proposes an action; nothing happens until the person
 * confirms it, and the confirmation is a row here before the write runs.
 */

/** `confirmed` is set before the write runs, so a write never runs twice or unrecorded. */
export const ACTION_STATUSES = ["proposed", "confirmed", "done", "failed", "dismissed"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name");
const Num = z.number().int().positive();
const Label = z.string().trim().min(1).max(50);

export const FileIssue = z.object({
  repo: Repo,
  title: z.string().trim().min(1).max(200),
  body: z.string().default(""),
  labels: z.array(z.string()).default([]),
});

export const Comment = z.object({
  repo: Repo,
  number: Num.describe("Issue or pull request number."),
  body: z.string().trim().min(1).max(60000),
});

export const SetLabels = z
  .object({
    repo: Repo,
    number: Num.describe("Issue or pull request number."),
    add: z.array(Label).default([]),
    remove: z.array(Label).default([]),
  })
  .refine((l) => l.add.length + l.remove.length > 0, "add or remove at least one label");

export const CloseIssue = z.object({
  repo: Repo,
  number: Num,
  reason: z.enum(["completed", "not_planned"]).default("completed"),
  comment: z.string().default("").describe("Posted before closing when not empty."),
});

export const OpenPull = z.object({
  repo: Repo,
  title: z.string().trim().min(1).max(200),
  body: z.string().default(""),
  head: z.string().trim().min(1).describe("The branch with the changes."),
  base: z.string().default("").describe("Target branch; the repo's default when empty."),
  draft: z.boolean().default(true),
});

export const MergePull = z.object({
  repo: Repo,
  number: Num,
  method: z.enum(["squash", "merge", "rebase"]).default("squash"),
  /** The head the proposal was made against; GitHub refuses the merge if it moved. */
  sha: z.string().default(""),
  /** The head branch, deleted after the merge when not empty. */
  branch: z.string().default(""),
});

export const RepoRef = z.object({ repo: Repo });

export const CancelJob = z.object({ id: z.string().min(1).describe("Job id or a unique prefix.") });

export const RetryJob = z.object({
  id: z.string().min(1).describe("Job id or a unique prefix."),
  harness: z
    .enum(["claude-code", "codex"])
    .optional()
    .describe("Run an agent job on this harness instead."),
  profile: Profile.partial().optional().describe("Override the model tier, effort, or model."),
});

export const SetRepoSetting = z.object({
  repo: Repo,
  key: z.enum(SETTING_KEYS as [SettingKey, ...SettingKey[]]),
  value: z
    .union([z.string(), z.number(), z.null()])
    .describe("The new value, one of the setting's choices; null resets it to the default."),
  /** The repo's visibility when proposed, which picks the defaults. */
  private: z.boolean().default(false),
});

export const PullRef = z.object({
  repo: z.string(),
  number: z.number().int().positive(),
  sha: z.string().default(""),
});

export const ACTION_KINDS = {
  file_issue: FileIssue,
  comment_on_issue: Comment,
  set_labels: SetLabels,
  close_issue: CloseIssue,
  create_pull_request: OpenPull,
  merge_pull_request: MergePull,
  add_repo: RepoRef,
  remove_repo: RepoRef,
  cancel_job: CancelJob,
  retry_job: RetryJob,
  rebase_dependency: PullRef,
  set_repo_setting: SetRepoSetting,
  start_research: StartResearch,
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

  /** An action by id or a unique prefix of it; throws when the prefix is ambiguous. */
  find(idOrPrefix: string): Action | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const rows = this.db
      .prepare("SELECT * FROM pending_actions WHERE id LIKE ? ORDER BY created_at DESC LIMIT 3")
      .all(`${idOrPrefix}%`) as Row[];
    if (rows.length > 1)
      throw new Error(
        `${idOrPrefix} matches ${rows.length} actions: ${rows.map((r) => r.id).join(", ")}`,
      );
    return rows[0] ? fromRow(rows[0]) : undefined;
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

  /** Every proposed write however old, plus writes that failed since `failedSince`. */
  open(failedSince: number): Action[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM pending_actions
         WHERE status = 'proposed' OR (status = 'failed' AND COALESCE(resolved_at, created_at) > ?)
         ORDER BY created_at DESC`,
      )
      .all(failedSince) as Row[];
    return rows.map(fromRow);
  }

  /** Run a proposed action through `perform`; the row records what happened either way. */
  async confirm(
    id: string,
    perform: (a: Action) => Promise<Record<string, unknown>>,
  ): Promise<Action | undefined> {
    const a = this.get(id);
    if (a?.status !== "proposed") return a;
    // The confirmation is recorded before anything runs, and only one caller wins it.
    const claimed = this.db
      .prepare(
        "UPDATE pending_actions SET status = 'confirmed' WHERE id = ? AND status = 'proposed'",
      )
      .run(id);
    if (claimed.changes !== 1) return this.get(id);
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

  /** Set aside a proposal, or a failed write the person has seen; it stops showing either way. */
  dismiss(id: string): Action | undefined {
    this.db
      .prepare(
        "UPDATE pending_actions SET status = 'dismissed', resolved_at = ? WHERE id = ? AND status IN ('proposed', 'failed')",
      )
      .run(Date.now(), id);
    return this.get(id);
  }

  /**
   * Propose a failed write again, unchanged, and set the failed one aside. The new proposal
   * still needs confirming; a write that did not fail is returned as it is.
   */
  retry(id: string, now = Date.now()): Action | undefined {
    const a = this.get(id);
    if (a?.status !== "failed") return a;
    const again = this.propose(a.kind as ActionKind, a.input, a.summary, now);
    this.dismiss(id);
    return again;
  }
}

function fromRow(r: Row): Action {
  return { ...r, input: JSON.parse(r.input), result: r.result ? JSON.parse(r.result) : null };
}
