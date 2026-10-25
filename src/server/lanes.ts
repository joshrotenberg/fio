import type { DatabaseSync } from "node:sqlite";

/**
 * Resident lanes (#134): a repo set to `resident` has its building work (implement, address
 * review, fix checks, resolve conflicts) queued as `lane` jobs of up to LANE_BATCH items,
 * drained by one resumed session per repo on the worker. Checks and reviews stay cold. This
 * module holds the setting, the repo profile a lane rolls into, and the report that compares
 * a lane period with the cold period before it.
 */

export const LANE_ACTIONS = [
  "implement_issue",
  "address_review",
  "fix_checks",
  "resolve_conflicts",
] as const;
export const LANE_BATCH = 3;
export const LANE_MODES = ["resident", "cold"] as const;
export type LaneMode = (typeof LANE_MODES)[number];

export type LaneSetting = { repo: string; mode: LaneMode; updated_at: number };
export type RepoProfile = { repo: string; text: string; source: string; updated_at: number };

/** The numbers #134 compares, for one stretch of time. */
export type LanePeriod = {
  start: number;
  end: number;
  jobs: number;
  items: number;
  failed_items: number;
  /** Every token the model read or wrote, cached input included, counted the same for both harnesses. */
  tokens: number;
  tokens_per_item: number | null;
  /** Tokens not served from cache: fresh input, cache writes, and output. */
  fresh_tokens: number;
  fresh_tokens_per_item: number | null;
  /** Claude jobs recorded before cache reads were (their tokens are undercounted). */
  jobs_missing_cache: number;
  /** Median minutes from queued to finished, per job. */
  median_minutes: number | null;
  conflict_jobs: number;
  merges: number;
  conflicts_per_merge: number | null;
  reviewed_prs: number;
  first_pass_approvals: number;
  first_pass_rate: number | null;
};

export type LaneReport = {
  repo: string;
  mode: LaneMode;
  since: number | null;
  lane: LanePeriod | null;
  before: LanePeriod | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lane_settings (
  repo TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_profiles (
  repo TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_profile_revisions (
  id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS repo_profile_revisions_repo ON repo_profile_revisions (repo, at);
`;

const actionList = LANE_ACTIONS.map((a) => `'${a}'`).join(", ");

export class Lanes {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(SCHEMA);
  }

  mode(repo: string): LaneMode {
    const row = this.db.prepare("SELECT mode FROM lane_settings WHERE repo = ?").get(repo) as
      | { mode: LaneMode }
      | undefined;
    return row?.mode ?? "cold";
  }

  /** Whether this action on this repo goes to the repo's lane rather than a cold job. */
  resident(repo: string, action: string): boolean {
    return (LANE_ACTIONS as readonly string[]).includes(action) && this.mode(repo) === "resident";
  }

  set(repo: string, mode: LaneMode, now = Date.now()): LaneSetting {
    this.db
      .prepare(
        `INSERT INTO lane_settings (repo, mode, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET mode = excluded.mode,
           updated_at = CASE WHEN lane_settings.mode = excluded.mode THEN lane_settings.updated_at ELSE excluded.updated_at END`,
      )
      .run(repo, mode, now);
    return this.get(repo);
  }

  get(repo: string): LaneSetting {
    const row = this.db.prepare("SELECT * FROM lane_settings WHERE repo = ?").get(repo) as
      | LaneSetting
      | undefined;
    return row ?? { repo, mode: "cold", updated_at: 0 };
  }

  list(): LaneSetting[] {
    return this.db
      .prepare("SELECT * FROM lane_settings ORDER BY repo")
      .all() as unknown as LaneSetting[];
  }

  profile(repo: string): RepoProfile | undefined {
    return this.db.prepare("SELECT * FROM repo_profiles WHERE repo = ?").get(repo) as
      | RepoProfile
      | undefined;
  }

  /** Replace the repo's profile, keeping the old text as a revision. */
  setProfile(repo: string, text: string, source: string, now = Date.now()): RepoProfile {
    this.db
      .prepare(
        `INSERT INTO repo_profiles (repo, text, source, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET text = excluded.text, source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(repo, text, source, now);
    this.db
      .prepare("INSERT INTO repo_profile_revisions (repo, text, source, at) VALUES (?, ?, ?, ?)")
      .run(repo, text, source, now);
    return this.profile(repo) as RepoProfile;
  }

  revisions(repo: string, limit = 20): { text: string; source: string; at: number }[] {
    return this.db
      .prepare(
        "SELECT text, source, at FROM repo_profile_revisions WHERE repo = ? ORDER BY at DESC, id DESC LIMIT ?",
      )
      .all(repo, limit) as { text: string; source: string; at: number }[];
  }

  /**
   * The lane period (since the repo turned resident) against the same length of time before
   * it. A repo that is not resident reports the last `days` against the `days` before.
   */
  report(repo: string, now = Date.now(), days = 7): LaneReport {
    const setting = this.get(repo);
    const resident = setting.mode === "resident" && setting.updated_at > 0;
    const since = resident ? setting.updated_at : now - days * 86_400_000;
    // The cold period before is at least `days` long, so a young lane still has a baseline.
    const length = Math.max(now - since, days * 86_400_000);
    return {
      repo,
      mode: setting.mode,
      since: resident ? since : null,
      lane: this.period(repo, since, now),
      before: this.period(repo, since - length, since),
    };
  }

  period(repo: string, start: number, end: number): LanePeriod {
    const jobs = this.db
      .prepare(
        `SELECT id, kind, input, status, created_at, finished_at FROM jobs
         WHERE project = ? AND created_at >= ? AND created_at < ? AND status IN ('done', 'failed')
           AND (kind = 'lane' OR (kind IN ('claude-code', 'codex')
             AND json_extract(input, '$.action') IN (${actionList})))`,
      )
      .all(repo, start, end) as {
      id: string;
      kind: string;
      input: string;
      status: string;
      created_at: number;
      finished_at: number | null;
    }[];
    let items = 0;
    let failed = 0;
    let tokens = 0;
    const minutes: number[] = [];
    const usage = this.db.prepare(
      "SELECT data FROM job_events WHERE job_id = ? AND type = 'usage'",
    );
    let fresh = 0;
    let missing = 0;
    for (const j of jobs) {
      const n =
        j.kind === "lane" ? ((JSON.parse(j.input) as { items?: unknown[] }).items?.length ?? 0) : 1;
      items += n;
      if (j.status === "failed") failed += n;
      let gap = false;
      for (const row of usage.all(j.id) as { data: string }[]) {
        const u = tokenCounts(JSON.parse(row.data) as Record<string, unknown>);
        tokens += u.total;
        fresh += u.fresh;
        gap ||= u.missingCache;
      }
      if (gap) missing += 1;
      if (j.finished_at) minutes.push((j.finished_at - j.created_at) / 60_000);
    }
    const count = (sql: string) =>
      Number((this.db.prepare(sql).get(repo, start, end) as { n: number }).n);
    const conflict_jobs = count(
      "SELECT COUNT(*) AS n FROM work WHERE repo = ? AND action = 'resolve_conflicts' AND created_at >= ? AND created_at < ? AND job_id IS NOT NULL",
    );
    const merges = count(
      "SELECT COUNT(*) AS n FROM work WHERE repo = ? AND action = 'merge_pr' AND status = 'done' AND updated_at >= ? AND updated_at < ?",
    );
    // First review of each PR reviewed in the window: did the cold reviewer approve it as built?
    const firsts = this.db
      .prepare(
        `SELECT r.verdict FROM reviews r
         WHERE r.repo = ? AND r.at >= ? AND r.at < ?
           AND r.at = (SELECT MIN(at) FROM reviews x WHERE x.repo = r.repo AND x.number = r.number)`,
      )
      .all(repo, start, end) as { verdict: string }[];
    const approvals = firsts.filter((r) => r.verdict === "approve").length;
    minutes.sort((a, b) => a - b);
    const median = minutes.length
      ? minutes.length % 2
        ? (minutes[(minutes.length - 1) / 2] as number)
        : ((minutes[minutes.length / 2 - 1] as number) + (minutes[minutes.length / 2] as number)) /
          2
      : null;
    return {
      start,
      end,
      jobs: jobs.length,
      items,
      failed_items: failed,
      tokens,
      tokens_per_item: items ? Math.round(tokens / items) : null,
      fresh_tokens: fresh,
      fresh_tokens_per_item: items ? Math.round(fresh / items) : null,
      jobs_missing_cache: missing,
      median_minutes: median === null ? null : Math.round(median * 10) / 10,
      conflict_jobs,
      merges,
      conflicts_per_merge: merges ? Math.round((conflict_jobs / merges) * 100) / 100 : null,
      reviewed_prs: firsts.length,
      first_pass_approvals: approvals,
      first_pass_rate: firsts.length ? Math.round((approvals / firsts.length) * 100) / 100 : null,
    };
  }
}

/**
 * One usage event as total and fresh tokens. Claude reports cached input apart from
 * input_tokens (cache_read_input_tokens, cache_creation_input_tokens); Codex counts cached
 * input inside input_tokens and reports cached_input_tokens as a part of it.
 */
export function tokenCounts(d: Record<string, unknown>): {
  total: number;
  fresh: number;
  missingCache: boolean;
} {
  const n = (k: string) => Number(d[k] ?? 0) || 0;
  if (d.provider === "codex") {
    const input = n("input_tokens");
    return {
      total: input + n("output_tokens"),
      fresh: input - n("cached_input_tokens") + n("output_tokens"),
      missingCache: false,
    };
  }
  const missingCache = !("cache_read_input_tokens" in d);
  const fresh = n("input_tokens") + n("cache_creation_input_tokens") + n("output_tokens");
  return { total: fresh + n("cache_read_input_tokens"), fresh, missingCache };
}
