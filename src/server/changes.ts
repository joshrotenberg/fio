import type { DatabaseSync } from "node:sqlite";
import type { Change, Changes } from "../shared/changes.ts";
import type { JobResult } from "../shared/jobs.ts";
import { parseRelease, releaseTool } from "../shared/releases.ts";
import type { Message } from "../shared/schema.ts";
import { checkState, type GitHub } from "./github.ts";
import { enrichRelease, releaseOverrides } from "./releases.ts";

const MAX_PULL_NUMBER = 2_147_483_647; // GitHub's GraphQL Int is signed 32-bit.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS changes (
  repo TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  number INTEGER,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL,
  checks TEXT NOT NULL,
  updated_at TEXT,
  created_by TEXT NOT NULL,
  PRIMARY KEY (repo, kind, ref)
);
CREATE TABLE IF NOT EXISTS change_exclusions (
  repo TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  PRIMARY KEY (repo, kind, ref)
);
`;

/** References are local facts. Only the refresh asks GitHub for their current state. */
export class ChangeStore {
  private db: DatabaseSync;
  revision = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(SCHEMA);
    if (
      !(this.db.prepare("PRAGMA table_info(changes)").all() as { name: string }[]).some(
        (c) => c.name === "release",
      )
    )
      this.db.exec("ALTER TABLE changes ADD COLUMN release TEXT");
    // Older versions accepted oversized numbers. Remove them before any refresh.
    this.db
      .prepare("DELETE FROM changes WHERE kind = 'pull' AND (number < 1 OR number > ?)")
      .run(MAX_PULL_NUMBER);
  }

  track(repo: string, kind: Change["kind"], ref: string, createdBy: Change["created_by"]) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
    if (
      kind === "pull"
        ? !/^[1-9]\d{0,9}$/.test(ref) || Number(ref) > MAX_PULL_NUMBER
        : !/^[a-f0-9]{7,40}$/i.test(ref)
    )
      return;
    repo = repo.toLowerCase();
    ref = ref.toLowerCase();
    if (
      this.db
        .prepare("SELECT 1 FROM change_exclusions WHERE repo = ? AND kind = ? AND ref = ?")
        .get(repo, kind, ref)
    )
      return;
    if (kind === "commit") {
      const existing = this.db
        .prepare(
          "SELECT ref FROM changes WHERE repo = ? AND kind = 'commit' AND (ref LIKE ? OR ? LIKE ref || '%') LIMIT 1",
        )
        .get(repo, `${ref}%`, ref) as { ref: string } | undefined;
      if (existing) ref = existing.ref;
    }
    const result = this.db
      .prepare(
        `INSERT INTO changes (repo, kind, ref, number, title, url, state, checks, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'unknown', 'none', ?)
         ON CONFLICT (repo, kind, ref) DO UPDATE SET created_by = 'fio'
         WHERE changes.created_by = 'human' AND excluded.created_by = 'fio'`,
      )
      .run(
        repo,
        kind,
        ref,
        kind === "pull" ? Number(ref) : null,
        kind === "pull" ? `${repo}#${ref}` : `${repo}@${ref.slice(0, 7)}`,
        `https://github.com/${repo}/${kind === "pull" ? "pull" : "commit"}/${ref}`,
        createdBy,
      );
    if (result.changes) this.revision++;
  }

  capture(text: string, createdBy: Change["created_by"] = "human") {
    // Full URLs are unambiguous. Shorthand numbers are resolved with issueOrPullRequest.
    for (const m of text.matchAll(
      /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|commit)\/([a-f0-9]+)\b/gi,
    )) {
      this.track(m[1] as string, m[2]?.toLowerCase() as Change["kind"], m[3] as string, createdBy);
    }
    for (const m of text.matchAll(/\b([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})\b/g)) {
      this.track(m[1] as string, "pull", m[2] as string, createdBy);
    }
    for (const m of text.matchAll(/\b([\w.-]+\/[\w.-]+)@([a-f0-9]{7,40})\b/gi)) {
      this.track(m[1] as string, "commit", m[2] as string, createdBy);
    }
  }

  message(message: Pick<Message, "parts">) {
    for (const part of message.parts) {
      if (part.type === "text") this.capture(part.text);
      if (
        part.type === "tool_call" &&
        (part.name === "get_pull" || part.name === "list_pull_files") &&
        typeof part.input.repo === "string" &&
        typeof part.input.number === "number"
      ) {
        this.track(part.input.repo, "pull", String(part.input.number), "human");
      }
    }
  }

  report(project: string, result: JobResult) {
    this.capture([result.done, result.next, result.decisions, result.snippet].join("\n"), "fio");
    for (const ref of result.artifacts.prs) {
      this.capture(ref, "fio");
      this.track(project, "pull", ref.replace(/^#/, ""), "fio");
    }
    for (const ref of result.artifacts.commits) {
      this.capture(ref, "fio");
      this.track(project, "commit", ref, "fio");
    }
  }

  list(): Change[] {
    return this.db
      .prepare("SELECT * FROM changes ORDER BY updated_at DESC, repo, kind, ref")
      .all()
      .map((row) => ({
        ...row,
        release: row.release ? JSON.parse(String(row.release)) : undefined,
      })) as Change[];
  }

  save(change: Change) {
    this.db
      .prepare(
        `UPDATE changes SET title = ?, url = ?, state = ?, checks = ?, updated_at = ?, release = ?
         WHERE repo = ? AND kind = ? AND ref = ?`,
      )
      .run(
        change.title,
        change.url,
        change.state,
        change.checks,
        change.updated_at,
        change.release ? JSON.stringify(change.release) : null,
        change.repo,
        change.kind,
        change.ref,
      );
  }

  exclude(change: Change) {
    this.db
      .prepare("INSERT OR IGNORE INTO change_exclusions (repo, kind, ref) VALUES (?, ?, ?)")
      .run(change.repo, change.kind, change.ref);
    this.db
      .prepare("DELETE FROM changes WHERE repo = ? AND kind = ? AND ref = ?")
      .run(change.repo, change.kind, change.ref);
  }
}

type PullNode = {
  __typename: "PullRequest";
  title: string;
  body?: string;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  baseRefOid?: string;
  mergeCommit?: { oid: string } | null;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  updatedAt: string;
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
};
type CommitNode = {
  __typename: "Commit";
  messageHeadline: string;
  url: string;
  committedDate: string;
  statusCheckRollup: { state: string } | null;
};
type Node = PullNode | CommitNode | { __typename: "Issue" };

/** One-minute cache, shared by polling clients; new references invalidate it immediately. */
export class ChangesCache {
  private store: ChangeStore;
  private gh: GitHub;
  private ttlMs: number;
  private last: { fetched_at: number; error: string | null; revision: number } | null = null;
  private inflight: Promise<Changes> | null = null;

  constructor(store: ChangeStore, gh: GitHub, ttlMs = 60_000) {
    this.store = store;
    this.gh = gh;
    this.ttlMs = ttlMs;
  }

  async get(refresh = false): Promise<Changes> {
    if (
      this.last &&
      !refresh &&
      this.last.revision === this.store.revision &&
      Date.now() - this.last.fetched_at < this.ttlMs
    ) {
      return {
        changes: this.store.list(),
        fetched_at: this.last.fetched_at,
        error: this.last.error,
      };
    }
    if (!this.inflight) {
      this.inflight = this.fetch().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async fetch(): Promise<Changes> {
    const fetched_at = Date.now();
    const revision = this.store.revision;
    let error: string | null = null;
    const changes = this.store.list();
    try {
      if (!this.gh.configured) throw new Error("GitHub token not configured");
      // Bound query size, including when a conversation has accumulated years of references.
      for (let offset = 0; offset < changes.length; offset += 50) {
        const batch = changes.slice(offset, offset + 50);
        const fields = batch.map((c, i) => {
          const [owner, name] = c.repo.split("/");
          const item =
            c.kind === "pull"
              ? `issueOrPullRequest(number: ${c.number}) {
                  __typename ... on PullRequest {
                    title body headRefName headRefOid baseRefName baseRefOid mergeCommit { oid } url state isDraft updatedAt
                    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
                  }
                }`
              : `object(expression: ${JSON.stringify(c.ref)}) {
                  __typename ... on Commit {
                    messageHeadline url committedDate statusCheckRollup { state }
                  }
                }`;
          return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { item: ${item} }`;
        });
        const data = await this.gh.graphql<Record<string, { item: Node | null } | null>>(
          `query { ${fields.join("\n")} }`,
          {},
          { allowNotFound: true },
        );
        for (const [i, change] of batch.entries()) {
          const node = data[`r${i}`]?.item;
          if (!node) {
            error = "Some changes could not be refreshed; stored state is shown";
          } else if (node.__typename === "Issue") {
            // owner/name#N can refer to an issue. It does not belong in Changes.
            this.store.exclude(change);
          } else if (node.__typename === "PullRequest") {
            const tool = releaseTool(
              { branch: node.headRefName ?? "", body: node.body ?? "" },
              releaseOverrides()[change.repo],
            );
            const parsed = tool
              ? {
                  ...parseRelease({ title: node.title, body: node.body ?? "" }, tool),
                  base_sha:
                    node.state === "MERGED"
                      ? (node.mergeCommit?.oid ?? node.baseRefOid)
                      : node.baseRefOid,
                  base_branch: node.baseRefName,
                }
              : undefined;
            const enriched =
              parsed && (node.state === "OPEN" || node.headRefOid)
                ? await enrichRelease(this.gh, change.repo, node.baseRefName ?? "main", {
                    number: change.number as number,
                    head_sha: node.headRefOid ?? "",
                    release: parsed,
                  })
                : undefined;
            this.store.save({
              ...change,
              release: enriched?.release ?? parsed,
              title: node.title,
              url: node.url,
              state:
                node.state === "MERGED"
                  ? "merged"
                  : node.state === "CLOSED"
                    ? "closed"
                    : node.isDraft
                      ? "draft"
                      : "open",
              checks: checkState(node.commits.nodes[0]?.commit.statusCheckRollup?.state),
              updated_at: node.updatedAt,
            });
          } else {
            this.store.save({
              ...change,
              title: node.messageHeadline,
              url: node.url,
              state: "committed",
              checks: checkState(node.statusCheckRollup?.state),
              updated_at: node.committedDate,
            });
          }
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.last = { fetched_at, error, revision };
    return { changes: this.store.list(), fetched_at, error };
  }
}
