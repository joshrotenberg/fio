import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Dependency, dependencyOf } from "../shared/dependencies.ts";
import type { Job } from "../shared/jobs.ts";
import { canRun } from "../shared/jobs.ts";
import { mergedHead, mergeOutcome } from "../shared/merge.ts";
import { type ProposalContext, proposalGuidance } from "../shared/proposals.ts";
import { parseRelease, pendingRelease, type Release, releaseTool } from "../shared/releases.ts";
import type { Dashboard, PullSummary, RepoStatus } from "../shared/schema.ts";
import { type RepoOverrides, type RepoSettings, resolveSettings } from "../shared/settings.ts";
import type { ActionStore } from "./actions.ts";
import { type Action, type Decision, decide } from "./decide.ts";
import {
  autoMergeAvailable,
  autoMergeRefusedAsClean,
  enableAutoMerge,
  type GitHub,
  mergePull,
  pickMergeMethod,
} from "./github.ts";
import { chooseHarness, HARNESSES, type Harness, monthStart, otherHarness } from "./harness.ts";
import type { JobStore } from "./jobs.ts";
import { LANE_BATCH, type Lanes } from "./lanes.ts";
import { type Gate, githubError, isConflict, isMoved, mergeGate } from "./mergeable.ts";
import { profileFor } from "./profiles.ts";
import { workPrompt } from "./prompts.ts";
import { proposalContext } from "./proposal-context.ts";
import type { RepoSettingsStore } from "./settings.ts";
import { type Retired, sweepStale } from "./stale.ts";

/**
 * The watch loop: repo state in, jobs or proposals out. Each candidate piece of work is
 * keyed by repo, action and number, so a tick never queues the same thing twice while a
 * job or proposal for it is open.
 */

export const WORK_STATUSES = [
  "queued",
  "proposed",
  "skipped",
  "dismissed",
  "done",
  "failed",
  "stale",
] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export type Work = {
  id: string;
  repo: string;
  action: Action;
  number: number;
  title: string;
  url: string;
  /** For PR work: the head commit the decision looked at. */
  sha: string;
  /** The harness this work wants, when the lifecycle fixes it (a review by the other one). */
  harness: Harness | null;
  dependency?: Dependency;
  release?: Release;
  release_check?: string;
  context?: ProposalContext;
  verdict: Decision["verdict"];
  rule: string;
  reason: string;
  status: WorkStatus;
  job_id: string | null;
  /** Why the last attempt did not land: GitHub's status and message, and what fio did next. */
  error: string | null;
  /** Which pass recorded it: "timer", "request", "chat", or "after job <id>". */
  pass?: string;
  created_at: number;
  updated_at: number;
};

export type Candidate = {
  repo: RepoStatus;
  action: Action;
  number: number;
  title: string;
  url: string;
  sha: string;
  harness: Harness | null;
  dependency?: Dependency;
  release?: Release;
  release_check?: string;
  context?: ProposalContext;
  decision: Decision;
};

/** How close an action is to done; lower goes first when acts compete for a repo's slots. */
const STAGE: Record<Action, number> = {
  merge_pr: 0,
  rebase_dependency: 1,
  dependency_status: 2,
  ready_pr: 0,
  resolve_conflicts: 1,
  fix_checks: 1,
  address_review: 1,
  regenerate_release: 1,
  check_pr: 2,
  check_release: 2,
  review_pr: 2,
  implement_issue: 3,
};

/**
 * Candidates in the order they get a repo's acts: work in progress before new work, the
 * PR closest to done first, and the oldest PR first within a step, so a newer PR's next step
 * never starves an older one. Implement candidates keep their priority order from `plan`.
 */
export function finishFirst(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort(
    (a, b) =>
      STAGE[a.action] - STAGE[b.action] ||
      (a.action === "implement_issue" ? 0 : a.number - b.number),
  );
}

export type Check = {
  repo: string;
  number: number;
  sha: string;
  result: "pass" | "fail";
  job_id: string;
  at: number;
};

/** "CHECKS: pass" or "CHECKS: fail" on the first line of a check job's done field. */
export function checkResult(done: string): Check["result"] | undefined {
  const m = /^\s*CHECKS:\s*(pass|fail)/i.exec(done);
  return m ? (m[1]?.toLowerCase() as Check["result"]) : undefined;
}

export type Review = {
  repo: string;
  number: number;
  sha: string;
  harness: string;
  verdict: "approve" | "changes";
  job_id: string;
  at: number;
};

const BUILT_BY = /Built by fio \((claude-code|codex)\)/;

/** The harness that built a PR, from the marker line the work-style rules require. */
export function builderOf(body: string): Harness | undefined {
  const m = BUILT_BY.exec(body);
  return m ? (m[1] as Harness) : undefined;
}

/** "VERDICT: approve" or "VERDICT: changes" on the first line of a review's done field. */
export function reviewVerdict(done: string): Review["verdict"] | undefined {
  const m = /^\s*VERDICT:\s*(approve|changes)/i.exec(done);
  return m ? (m[1]?.toLowerCase() as Review["verdict"]) : undefined;
}

/** Open implement_issue proposals per repo, so a backlog does not flood the panel. */
const MAX_PROPOSALS_PER_REPO = 3;
/** "Not now" holds this long; a skip with the same reason is noted once a day. */
const DISMISS_HOLD_MS = 7 * 24 * 3600_000;
const SKIP_HOLD_MS = 24 * 3600_000;

const PRIORITY = (labels: string[]) =>
  labels.includes("p1") ? 0 : labels.includes("p2") ? 1 : labels.includes("p3") ? 2 : 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS work (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  action TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  sha TEXT NOT NULL DEFAULT '',
  harness TEXT,
  verdict TEXT NOT NULL,
  rule TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  job_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_key ON work (repo, action, number, status);
CREATE TABLE IF NOT EXISTS reviews (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  sha TEXT NOT NULL,
  harness TEXT NOT NULL,
  verdict TEXT NOT NULL,
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_key ON reviews (repo, number, sha, at);
CREATE TABLE IF NOT EXISTS checks (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  sha TEXT NOT NULL,
  result TEXT NOT NULL,
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS checks_key ON checks (repo, number, sha, at);
`;

/** Every candidate action the current state suggests, with its decision. */
export function plan(
  d: Dashboard,
  o: {
    me: string;
    activeJobs: (repo: string) => number;
    failedAttempts: (repo: string, action: Action, n: number) => number;
    /** When work on this item last finished done, if ever. */
    lastDone?: (repo: string, action: Action, n: number) => number | undefined;
    /** fio's own review of this head commit, if any. */
    reviewOf: (repo: string, n: number, sha: string) => Review | undefined;
    /** fio's own check of this head commit, when the repo has no CI. */
    checkOf: (repo: string, n: number, sha: string) => Check | undefined;
    releaseCheckOf?: (
      repo: string,
      n: number,
      sha: string,
      base: string,
    ) => { result: string; summary: string } | undefined;
    harnesses: Harness[];
    /** fio's own repo, owner/name; merges there that change its rules ask. */
    selfRepo?: string;
    /** A repo's stored rule overrides; none means its defaults. */
    settingsOf?: (repo: string) => RepoOverrides;
  },
): Candidate[] {
  const out: Candidate[] = [];
  for (const repo of d.repos) {
    const full = `${repo.owner}/${repo.name}`;
    const ctx = (
      extra: { pull?: RepoStatus["pulls"][number]; issue?: RepoStatus["issues"][number] },
      action: Action,
      n: number,
    ) => ({
      me: o.me,
      repo,
      active_jobs: o.activeJobs(full),
      failed_attempts: o.failedAttempts(full, action, n),
      self_repo: o.selfRepo,
      settings: o.settingsOf?.(full),
      ...extra,
    });
    const releaseKey = (p: RepoStatus["pulls"][number]) => {
      if (dependencyOf(p, o.me) || p.kind === "pull") return null;
      const tool = p.release?.tool ?? releaseTool(p);
      if (!tool) return null;
      const r = p.release ?? parseRelease(p, tool);
      return `${tool}|${r.base_branch ?? ""}|${tool === "release-plz" ? "" : p.branch}|${r.versions
        .map((v) => v.package)
        .sort()
        .join(",")}`;
    };
    for (const original of repo.pulls) {
      const key = releaseKey(original);
      if (
        key &&
        repo.pulls.some(
          (p) =>
            p.number !== original.number &&
            releaseKey(p) === key &&
            (p.updated_at > original.updated_at ||
              (p.updated_at === original.updated_at && p.number > original.number)),
        )
      )
        continue;
      const dependency = dependencyOf(original, o.me);
      const tool = dependency || original.kind === "pull" ? null : releaseTool(original);
      const pull = dependency
        ? { ...original, kind: "pull" as const, release: undefined }
        : original.release
          ? original
          : tool
            ? { ...original, kind: "release" as const, release: parseRelease(original, tool) }
            : original;
      const release = pull.release
        ? {
            ...pull.release,
            pending: repo.pulls
              .filter(
                (p) =>
                  p.number !== pull.number &&
                  p.kind !== "release" &&
                  (p.kind === "pull" || !releaseTool(p)) &&
                  !p.draft &&
                  (p.review === "approved" ||
                    o.reviewOf(full, p.number, p.head_sha)?.verdict === "approve") &&
                  p.checks !== "failure" &&
                  p.mergeable === "mergeable",
              )
              .map((p) => pendingRelease(p, pull.release as Release)),
          }
        : undefined;
      const releaseCheck = release
        ? o.releaseCheckOf?.(full, pull.number, pull.head_sha, release.base_sha ?? "")
        : undefined;
      const add = (action: Action, harness: Harness | null = null) =>
        out.push({
          repo,
          action,
          number: pull.number,
          title: pull.title,
          url: pull.url,
          sha: pull.head_sha,
          harness,
          dependency,
          release,
          release_check: releaseCheck?.summary,
          decision: decide(action, ctx({ pull }, action, pull.number)),
        });
      // The lifecycle: conflicts and failing checks first (CI's or fio's own); with no CI, a
      // check job on the head; then a review of the head by the other harness; then changes
      // it asked for; then ready; then merge.
      if (release) {
        if (pull.mergeable === "conflicting") add("regenerate_release");
        else if (pull.checks === "pending" || pull.commits === 0) continue;
        else if (!releaseCheck) add("check_release");
        else if (releaseCheck.result !== "pass" || pull.checks === "failure" || release.error)
          add("regenerate_release");
        else if (pull.draft) add("ready_pr");
        else add("merge_pr");
        continue;
      }
      const own = pull.checks === "none" ? o.checkOf(full, pull.number, pull.head_sha) : undefined;
      if (dependency) {
        if (pull.mergeable === "conflicting") add("rebase_dependency");
        else if (
          pull.checks === "failure" ||
          own?.result === "fail" ||
          pull.checks === "pending" ||
          pull.commits === 0
        )
          add("dependency_status");
        else if (pull.checks === "none" && !own) add("check_pr");
        else if (pull.auto_merge) continue;
        else if (pull.draft) add("ready_pr");
        else add("merge_pr");
        if (own?.result === "fail") {
          const candidate = out[out.length - 1];
          if (candidate) candidate.decision.reason = "repository checks failed";
        }
        continue;
      }
      if (pull.mergeable === "conflicting") add("resolve_conflicts");
      else if (pull.checks === "failure" || own?.result === "fail") add("fix_checks");
      else if (pull.checks === "pending" || pull.commits === 0) continue;
      else if (pull.checks === "none" && !own) add("check_pr");
      else {
        const review = o.reviewOf(full, pull.number, pull.head_sha);
        const builder = builderOf(pull.body);
        if (!review)
          add("review_pr", builder ? (otherHarness(builder, o.harnesses) ?? null) : null);
        else if (review.verdict === "changes") add("address_review", builder ?? null);
        else if (pull.draft) add("ready_pr", builder ?? null);
        else add("merge_pr");
      }
    }
    const issues = [...repo.issues].sort((a, b) => PRIORITY(a.labels) - PRIORITY(b.labels));
    for (const issue of issues) {
      if (issue.linked_prs.length) continue;
      // An implementation that finished with nothing to show (a multi-PR issue whose PRs say
      // "Part of", work already done) is not run again until the issue itself changes: a new
      // label, comment or edit moves its updated_at and re-arms it. Without this, a done job
      // followed by the pass it triggers repeats every few minutes.
      const done = o.lastDone?.(full, "implement_issue", issue.number);
      const changed = Date.parse(issue.updated_at) || 0;
      const held = done !== undefined && changed <= done;
      out.push({
        repo,
        action: "implement_issue",
        number: issue.number,
        title: issue.title,
        url: issue.url,
        sha: "",
        harness: null,
        decision: held
          ? {
              verdict: "skip",
              rule: "no-progress",
              reason: `the last run finished ${new Date(done).toISOString().slice(0, 16)}Z without a linked PR, and the issue has not changed since`,
            }
          : decide("implement_issue", ctx({ issue }, "implement_issue", issue.number)),
      });
    }
  }
  return out;
}

export type WatchDeps = {
  /** For the direct steps: marking ready and merging. Without it those steps are proposed only. */
  github?: GitHub;
  actions?: ActionStore;
  /** Called after a direct merge lands, so a merge to fio itself can queue a deploy. */
  afterMerge?: (merged: { repo: string; number: number; sha: string; release?: Release }) => void;
  /** Per-repo rules; without it every repo uses the defaults for its visibility. */
  settings?: RepoSettingsStore;
  /** Repos whose building work goes to a resident lane (#134); all cold without it. */
  lanes?: Lanes;
  /** A fresh dashboard for the pass a finished job starts; without it only the timer passes. */
  refresh?: () => Promise<Dashboard>;
  /** How long after a job finishes its repo's pass runs, so a burst is one pass; 30 seconds. */
  followUpMs?: number;
  /** Cold acts queued or running per repo at once; FIO_REPO_ACTS, 2 by default. */
  repoActs?: number;
  /** While true, a pass decides nothing: the global pause. */
  paused?: () => boolean;
};

const DIRECT: Action[] = ["ready_pr", "merge_pr", "rebase_dependency"];

/** Per-pass counts: cold acts open and implement_issue proposals made, by repo, and who is passing. */
type Limits = { acts: Map<string, number>; proposed: Map<string, number>; pass: string };
const newLimits = (pass = "request"): Limits => ({ acts: new Map(), proposed: new Map(), pass });

const repoActs = () => {
  const n = Number(process.env.FIO_REPO_ACTS ?? 2);
  return Number.isInteger(n) && n > 0 ? n : 2;
};

const selfRepo = () => process.env.FIO_SELF_REPO || "joshrotenberg/fio";

/** Dashboard reads ask for a stale sweep; at most one runs a minute. */
const SWEEP_EVERY_MS = 60_000;

const AGAIN = "; a merge is proposed again on the new head after checks and review";
const moved = (from: string, to: string) =>
  `head moved from ${from.slice(0, 7)} to ${to.slice(0, 7)}${AGAIN}`;

export class Watch {
  private db: DatabaseSync;
  private jobs: JobStore;
  private me: string;
  private deps: WatchDeps;
  /** Pull requests by repo and number, from the last look, for the direct steps. */
  private pulls = new Map<string, { repo: RepoStatus; pull: PullSummary }>();
  last: { at: number; candidates: Candidate[]; error: string | null } | null = null;
  /** The last stale sweep: when it ran and what it retired. */
  lastSweep: { at: number; retired: Retired[] } | null = null;
  private sweeping: Promise<Retired[]> | null = null;
  /** Repos whose jobs finished, with those job ids, waiting for their follow-up pass. */
  private followUps = new Map<string, string[]>();
  private followTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tail of the pass chain: every pass starts after the one before it ends. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(db: DatabaseSync, jobs: JobStore, me: string, deps: WatchDeps = {}) {
    this.db = db;
    this.jobs = jobs;
    this.me = me;
    this.deps = deps;
    this.db.exec(SCHEMA);
    const cols = this.db.prepare("PRAGMA table_info(work)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "context"))
      this.db.exec("ALTER TABLE work ADD COLUMN context TEXT");
    if (!cols.some((c) => c.name === "error"))
      this.db.exec("ALTER TABLE work ADD COLUMN error TEXT");
    if (!cols.some((c) => c.name === "release"))
      this.db.exec("ALTER TABLE work ADD COLUMN release TEXT");
    if (!cols.some((c) => c.name === "release_check"))
      this.db.exec("ALTER TABLE work ADD COLUMN release_check TEXT");
    if (!cols.some((c) => c.name === "dependency"))
      this.db.exec("ALTER TABLE work ADD COLUMN dependency TEXT");
    if (!cols.some((c) => c.name === "pass")) this.db.exec("ALTER TABLE work ADD COLUMN pass TEXT");
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS release_checks (repo TEXT NOT NULL, number INTEGER NOT NULL, sha TEXT NOT NULL, base TEXT NOT NULL, result TEXT NOT NULL, summary TEXT NOT NULL, job_id TEXT NOT NULL, at INTEGER NOT NULL)`,
    );
    this.jobs.events.on(
      "finished",
      (job: {
        id: string;
        status: string;
        kind?: string;
        harness: string | null;
        project?: string;
        result: { done: string } | null;
      }) => {
        if (job.kind === "plain_merge" && this.mergeFinished(job)) {
          if (job.project) this.followUp(job.project, job.id);
          return;
        }
        this.jobFinished(job.id, job.status === "done" ? "done" : "failed");
        if (job.project) this.followUp(job.project, job.id);
        if (job.status === "done" && job.result) {
          this.recordReview(job.id, job.harness ?? "", job.result.done);
          this.recordCheck(job.id, job.result.done);
          this.recordReleaseCheck(job.id, job.result.done);
        }
      },
    );
    this.jobs.events.on(
      "cancelled",
      (job: { id: string } | undefined) => job && this.jobFinished(job.id, "dismissed"),
    );
  }

  /** Candidates and decisions for the current state, recorded as the last look but not acted on. */
  preview(d: Dashboard, now = Date.now(), scope?: Set<string>): Candidate[] {
    const candidates = plan(d, {
      me: this.me,
      activeJobs: (repo) => this.activeJobs(repo),
      failedAttempts: (repo, action, n) => this.count(repo, action, n, "failed"),
      lastDone: (repo, action, n) => this.lastDone(repo, action, n),
      reviewOf: (repo, n, sha) => this.reviewOf(repo, n, sha),
      checkOf: (repo, n, sha) => this.checkOf(repo, n, sha),
      releaseCheckOf: (repo, n, sha, base) => this.releaseCheckOf(repo, n, sha, base),
      harnesses: this.harnesses(),
      selfRepo: selfRepo(),
      settingsOf: (repo) => this.overridesOf(repo),
    });
    const recentJobs = new Map<string, Job[]>();
    for (const c of candidates) {
      const full = `${c.repo.owner}/${c.repo.name}`;
      const pull =
        c.action !== "implement_issue"
          ? c.repo.pulls.find((p) => p.number === c.number)
          : undefined;
      let jobs = recentJobs.get(full);
      if (!jobs) {
        jobs = this.jobs.list({ project: full, limit: 50 });
        recentJobs.set(full, jobs);
      }
      c.context = proposalContext(c, {
        me: this.me,
        now,
        pull,
        issue: !pull ? c.repo.issues.find((i) => i.number === c.number) : undefined,
        check: pull ? this.checkOf(full, c.number, c.sha) : undefined,
        review: pull ? this.reviewOf(full, c.number, c.sha) : undefined,
        reviews: pull ? this.reviewsOf(full, c.number, c.sha) : [],
        jobs,
        resident: Boolean(this.deps.lanes?.resident(full, c.action)),
      });
    }
    for (const c of candidates) {
      if (!c.context || c.action === "implement_issue") continue;
      const full = `${c.repo.owner}/${c.repo.name}`;
      c.context.related = [
        ...candidates
          .filter(
            (other) =>
              other !== c &&
              `${other.repo.owner}/${other.repo.name}` === full &&
              (other.number === c.number ||
                other.release ||
                (c.release && other.action !== "implement_issue")),
          )
          .map((other) => ({
            ref: `${full}#${other.number}`,
            title: other.title,
            url: other.url,
            reason:
              other.number === c.number
                ? `Also waiting to ${other.action.replaceAll("_", " ")}.`
                : other.release
                  ? "This release may need regeneration after another PR merges."
                  : "This PR may change the pending release.",
          })),
        ...c.repo.pulls
          .filter(
            (p) =>
              p.number !== c.number &&
              p.release &&
              !candidates.some((other) => other.repo === c.repo && other.number === p.number),
          )
          .map((p) => ({
            ref: `${full}#${p.number}`,
            title: p.title,
            url: p.url,
            reason: "This release may need regeneration after another PR merges.",
          })),
      ];
    }
    // A pass for some repos keeps what the last look knew about the others.
    const kept = (this.last?.candidates ?? []).filter(
      (c) => scope && !scope.has(`${c.repo.owner}/${c.repo.name}`),
    );
    this.last = { at: now, candidates: [...kept, ...candidates], error: d.error };
    for (const key of [...this.pulls.keys()])
      if (!scope || scope.has(key.split("#")[0] ?? "")) this.pulls.delete(key);
    for (const r of d.repos)
      for (const p of r.pulls)
        this.pulls.set(`${r.owner}/${r.name}#${p.number}`, { repo: r, pull: p });
    return candidates;
  }

  /**
   * One pass: decide every candidate, queue the acts, propose the asks, note the skips.
   * A target (repo and number) has at most one act queued or running, and a repo at most
   * `repoActs` cold acts; the others are left for a later pass rather than recorded as skipped.
   */
  tick(d: Dashboard, now = Date.now(), by = "timer"): Promise<Work[]> {
    // The timer, the endpoint, and the chat can all ask for a tick; one waiting is joined, and
    // every pass runs after the one before it, so two never decide the same candidate at once.
    this.ticking ??= this.serial(() => {
      this.ticking = null;
      return this.pass(d, now, by);
    });
    return this.ticking;
  }

  private ticking: Promise<Work[]> | null = null;

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  /** Note a finished job; its repo gets a pass once the follow-up window closes. */
  private followUp(repo: string, jobId: string) {
    if (!this.deps.refresh || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
    this.followUps.set(repo, [...(this.followUps.get(repo) ?? []), jobId]);
    // The window opens at the first finish and is not extended, so a steady stream of
    // finishes still gets a pass every window.
    this.followTimer ??= setTimeout(() => {
      this.followTimer = null;
      void this.flushFollowUps().catch((e) => console.error("watch follow-up failed:", e));
    }, this.deps.followUpMs ?? 30_000);
    this.followTimer.unref?.();
  }

  /**
   * The pass finished jobs asked for: a fresh dashboard, then a pass over only their repos.
   * Runs in the pass chain, so it waits for a tick in progress.
   */
  flushFollowUps(now?: number): Promise<Work[]> {
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = null;
    const due = new Map(this.followUps);
    this.followUps.clear();
    const refresh = this.deps.refresh;
    if (!due.size || !refresh) return Promise.resolve([]);
    return this.serial(async () => {
      const d = await refresh();
      const scope = new Set(due.keys());
      const ids = [...due.values()].flat().map((id) => id.slice(0, 8));
      const by = `after job${ids.length > 1 ? "s" : ""} ${ids.join(", ")}`;
      const touched = await this.pass(
        { ...d, repos: d.repos.filter((r) => scope.has(`${r.owner}/${r.name}`)) },
        now ?? Date.now(),
        by,
        scope,
      );
      if (touched.length)
        console.error(
          `watch (${by}): ${touched.map((w) => `${w.action} ${w.repo}#${w.number} ${w.status}`).join("; ")}`,
        );
      return touched;
    });
  }

  private async pass(d: Dashboard, now: number, by: string, scope?: Set<string>): Promise<Work[]> {
    const candidates = this.preview(d, now, scope);
    // Paused: the plan is still read (the dashboard shows it), but nothing is decided or queued.
    if (this.deps.paused?.()) return [];
    const touched: Work[] = [];
    // Proposals whose candidate left the plan (issue closed, PR merged or gone) are over.
    const live = new Map(
      candidates.map((c) => [`${c.repo.owner}/${c.repo.name}|${c.action}|${c.number}`, c]),
    );
    // A failed snapshot has no candidates because it has no data, not because the work is over.
    // The dashboard lists only the most recent open items, so an item missing from it may
    // still be open; those are looked up before a proposal is retired.
    const seen = new Set(
      d.repos.flatMap((r) => [
        ...r.issues.map((i) => `${r.owner}/${r.name}#${i.number}`),
        ...r.pulls.map((p) => `${r.owner}/${r.name}#${p.number}`),
      ]),
    );
    const proposals = this.proposals().filter((w) => !scope || scope.has(w.repo));
    for (const w of d.error ? [] : proposals) {
      const sha = live.get(`${w.repo}|${w.action}|${w.number}`)?.sha;
      if (sha !== undefined) {
        if (w.release) {
          // A release card is pinned to the head and contents it was decided on.
          const current = candidates.find(
            (c) =>
              `${c.repo.owner}/${c.repo.name}` === w.repo &&
              c.action === w.action &&
              c.number === w.number,
          );
          if (
            current?.sha === w.sha &&
            JSON.stringify(current.release) === JSON.stringify(w.release)
          )
            continue;
        } else {
          // A merge is pinned to the head it was decided on; a new head is planned afresh.
          if (w.action === "merge_pr" && w.sha && sha !== w.sha) {
            touched.push(this.retire(w.id, moved(w.sha, sha), now));
            continue;
          }
          // Re-decide when settings turn a proposal into an act or switch it off.
          // Transient skips, such as unknown mergeability, keep the existing card.
          const decided = live.get(`${w.repo}|${w.action}|${w.number}`)?.decision;
          if (decided && (decided.verdict === "act" || decided.rule === "setting-off"))
            touched.push(
              this.retire(w.id, `re-decided: ${decided.verdict}, ${decided.reason}`, now),
            );
          continue;
        }
      } else if (
        !seen.has(`${w.repo}#${w.number}`) &&
        (await this.stillOpen(w)) &&
        !candidates.some((c) => c.release && `${c.repo.owner}/${c.repo.name}` === w.repo)
      )
        continue;
      this.db
        .prepare("UPDATE work SET status = 'stale', updated_at = ? WHERE id = ?")
        .run(now, w.id);
      touched.push(this.get(w.id) ?? w);
    }
    // Status rows describe the current head only; changed states leave the dependency card.
    for (const row of d.error
      ? []
      : this.db
          .prepare("SELECT * FROM work WHERE dependency IS NOT NULL AND status = 'skipped'")
          .all()) {
      const w = workRow(row);
      if (scope && !scope.has(w.repo)) continue;
      if (
        !candidates.some(
          (c) =>
            `${c.repo.owner}/${c.repo.name}` === w.repo &&
            c.number === w.number &&
            c.action === w.action &&
            c.sha === w.sha &&
            c.decision.reason === w.reason,
        )
      )
        this.retire(w.id, "dependency state changed", now);
    }
    const limits = newLimits(by);
    for (const c of finishFirst(candidates)) touched.push(...(await this.consider(c, now, limits)));
    if (!d.error) await this.sweep(now);
    return touched;
  }

  /**
   * Retire Needs you items whose issue or PR has closed or merged (see stale.ts). Runs at the
   * end of every pass; one in flight is joined. A failed sweep keeps every item.
   */
  sweep(now = Date.now()): Promise<Retired[]> {
    const gh = this.deps.github;
    if (!gh) return Promise.resolve([]);
    this.sweeping ??= sweepStale({ github: gh, jobs: this.jobs, actions: this.deps.actions }, now)
      .catch((e: unknown) => {
        console.error("stale sweep failed:", e);
        return [] as Retired[];
      })
      .then((retired) => {
        this.lastSweep = { at: now, retired };
        if (retired.length)
          console.error(
            `watch: retired ${retired.map((r) => `${r.kind} ${r.target} ${r.outcome}`).join("; ")}`,
          );
        return retired;
      })
      .finally(() => {
        this.sweeping = null;
      });
    return this.sweeping;
  }

  /** A sweep when the last one is more than a minute old, for a dashboard read; not awaited. */
  sweepSoon(now = Date.now()): void {
    if (this.sweeping || (this.lastSweep && now - this.lastSweep.at < SWEEP_EVERY_MS)) return;
    void this.sweep(now);
  }

  /** One candidate through the rules: queued, performed, proposed, noted as skipped, or left for later. */
  private async consider(c: Candidate, now: number, limits: Limits): Promise<Work[]> {
    const repo = `${c.repo.owner}/${c.repo.name}`;
    const existing = this.open(repo, c.action, c.number);
    if (existing) {
      if (existing.status === "proposed") {
        // Refresh the facts, but an act or skip is not a new reason to ask for confirmation.
        const decision = c.decision.verdict === "ask" ? c.decision : existing;
        const context = c.context && {
          ...c.context,
          waiting: proposalGuidance(c.action, decision.rule, decision.reason).waiting,
        };
        this.db
          .prepare(
            "UPDATE work SET title = ?, reason = ?, rule = ?, sha = ?, harness = ?, context = ? WHERE id = ?",
          )
          .run(
            c.title,
            decision.reason,
            decision.rule,
            c.sha,
            c.harness,
            context ? JSON.stringify(context) : null,
            existing.id,
          );
      }
      return [];
    }
    if (
      c.action === "rebase_dependency" &&
      this.db
        .prepare(
          "SELECT id FROM work WHERE repo = ? AND number = ? AND action = 'rebase_dependency' AND sha = ? AND status IN ('queued', 'proposed', 'done', 'failed') LIMIT 1",
        )
        .get(repo, c.number, c.sha)
    )
      return [];
    c.context ??= proposalContext(c, {
      me: this.me,
      now,
      pull: this.pulls.get(`${repo}#${c.number}`)?.pull,
      check: this.checkOf(repo, c.number, c.sha),
      review: this.reviewOf(repo, c.number, c.sha),
      jobs: this.jobs.list({ project: repo, limit: 50 }),
      resident: Boolean(this.deps.lanes?.resident(repo, c.action)),
    });
    let decision = c.decision;
    // Mergeability is read fresh before a merge is proposed or run: the dashboard's can be old.
    if (c.action === "merge_pr" && !c.release && decision.verdict !== "skip" && this.deps.github) {
      const gate = await this.gate(repo, c.number, c.sha);
      // Not computed yet asks again next tick; a moved head is planned again on the next look.
      if (gate.kind === "wait" || gate.kind === "moved") return [];
      if (gate.kind === "conflict")
        return this.routeConflict(
          { repo, number: c.number, sha: c.sha, title: c.title, url: c.url },
          gate.reason,
          now,
          limits,
        );
      if (gate.kind === "refused")
        decision = { verdict: "skip", rule: "mergeable", reason: gate.reason };
    }
    // An auto-merge already turned on for this head: GitHub finishes it.
    if (
      c.action === "merge_pr" &&
      decision.verdict === "act" &&
      this.db
        .prepare(
          "SELECT 1 FROM work WHERE repo = ? AND action = 'merge_pr' AND number = ? AND sha = ? AND status = 'done' LIMIT 1",
        )
        .get(repo, c.number, c.sha)
    )
      return [];
    const lane = decision.verdict === "act" && Boolean(this.deps.lanes?.resident(repo, c.action));
    if (lane && !this.laneRoom(repo)) return [];
    // One act at a time per target, whatever the action, lane or cold.
    if (decision.verdict === "act" && this.busy(repo, c.number)) return [];
    if (
      decision.verdict === "act" &&
      c.action === "implement_issue" &&
      this.areaBusy(repo, c.number)
    )
      return [];
    if (decision.verdict === "act" && !lane && !DIRECT.includes(c.action)) {
      // Cold acts already queued or running count; a direct step finishes within the pass and
      // holds no job, so it takes no slot.
      const n = limits.acts.get(repo) ?? this.activeJobs(repo);
      if (n >= (this.deps.repoActs ?? repoActs())) return [];
      limits.acts.set(repo, n + 1);
    }
    if (decision.verdict === "ask") {
      const dismissed = c.release
        ? this.db
            .prepare(
              "SELECT * FROM work WHERE repo = ? AND action = ? AND number = ? AND sha = ? AND status = 'dismissed' AND updated_at >= ?",
            )
            .all(repo, c.action, c.number, c.sha, now - DISMISS_HOLD_MS)
            .map(workRow)
            .some((w) => w.release?.base_sha === c.release?.base_sha)
        : this.count(repo, c.action, c.number, "dismissed", now - DISMISS_HOLD_MS) > 0;
      if (dismissed) return [];
      // The cap is for the backlog; PR lifecycle asks are bounded by open PRs and always recorded.
      if (c.action === "implement_issue") {
        const n =
          limits.proposed.get(repo) ?? this.count(repo, "implement_issue", undefined, "proposed");
        if (n >= MAX_PROPOSALS_PER_REPO) return [];
        limits.proposed.set(repo, n + 1);
      }
    }
    const w: Work = {
      id: randomUUID(),
      repo,
      action: c.action,
      number: c.number,
      title: c.title,
      url: c.url,
      sha: c.sha,
      harness: c.harness,
      dependency: c.dependency,
      release: c.release,
      release_check: c.release_check,
      context: decision.verdict === "ask" ? c.context : undefined,
      verdict: decision.verdict,
      rule: decision.rule,
      reason: decision.reason,
      status:
        decision.verdict === "act" ? "queued" : decision.verdict === "ask" ? "proposed" : "skipped",
      job_id: null,
      error: null,
      pass: limits.pass,
      created_at: now,
      updated_at: now,
    };
    if (
      w.status === "skipped" &&
      (c.dependency
        ? Boolean(
            this.db
              .prepare(
                "SELECT id FROM work WHERE repo = ? AND action = ? AND number = ? AND sha = ? AND reason = ? AND status = 'skipped' AND updated_at >= ?",
              )
              .get(repo, c.action, c.number, c.sha, c.decision.reason, now - SKIP_HOLD_MS),
          )
        : this.count(repo, c.action, c.number, "skipped", now - SKIP_HOLD_MS) > 0)
    )
      return [];
    if (w.status === "queued" && DIRECT.includes(w.action)) {
      this.insert(w);
      const more = await this.perform(w, limits);
      return [this.get(w.id) ?? w, ...more];
    }
    if (c.action === "review_pr" && w.status !== "skipped") {
      const carried = await this.carryReview(w, c.repo.default_branch, now);
      if (carried) return [carried];
    }
    if (w.status === "queued") w.job_id = this.dispatch(w, lane, c.repo.default_branch).id;
    this.insert(w);
    return [w];
  }

  /**
   * The job for a piece of work. Conflicts go to a plain merge first (no model) when a live
   * worker could claim one for this repo and none was tried on this head; the rest go to the
   * lane or a cold job.
   */
  private dispatch(w: Work, lane: boolean, base?: string) {
    const pr = this.pulls.get(`${w.repo}#${w.number}`);
    const branch = pr?.pull.branch;
    const defaultBranch = base ?? pr?.repo.default_branch;
    const needs = { repos: [w.repo], credentials: ["gh"] };
    if (
      w.action === "resolve_conflicts" &&
      branch &&
      defaultBranch &&
      !this.jobs.tried("plain_merge", w.repo, w.number, w.sha) &&
      this.jobs.liveWorkers().some((x) => x.kinds.includes("plain_merge") && canRun(x, needs))
    )
      return this.jobs.enqueue({
        project: w.repo,
        kind: "plain_merge",
        input: {
          repo: w.repo,
          branch,
          sha: w.sha,
          base: defaultBranch,
          pass: w.pass ?? "",
          action: w.action,
          number: w.number,
        },
        needs,
      });
    return lane ? this.enqueueLane(w) : this.enqueue(w);
  }

  /**
   * A plain merge is over. Pushed: the work is done, and the check it ran counts for the new
   * head. Moved: the work is retired and planned again on the new head. Anything else (a
   * conflict, a failing check, a failed job) hands the same work to an agent, told what the
   * merge found. Returns whether it handled the work row.
   */
  private mergeFinished(job: {
    id: string;
    status: string;
    result: { done: string } | null;
  }): boolean {
    const row = this.db
      .prepare(
        "SELECT * FROM work WHERE job_id = ? AND action = 'resolve_conflicts' AND status = 'queued'",
      )
      .get(job.id);
    if (!row) return false;
    const w = workRow(row);
    const done = job.status === "done" ? (job.result?.done ?? "") : "";
    const outcome = mergeOutcome(done);
    const head = mergedHead(done);
    if (outcome === "pushed" && head) {
      this.db
        .prepare(
          "INSERT INTO checks (repo, number, sha, result, job_id, at) VALUES (?, ?, ?, 'pass', ?, ?)",
        )
        .run(w.repo, w.number, head, job.id, Date.now());
      return false;
    }
    if (outcome === "moved") {
      this.retire(w.id, "the branch moved during the plain merge; planned again on the new head");
      return true;
    }
    const found =
      outcome === "conflict" || outcome === "fail"
        ? done.split("\n").slice(1).join("\n").trim()
        : "The plain merge job did not finish.";
    const note = `fio tried a plain \`git merge\` of the default branch first, with no model. ${found}`;
    const lane = Boolean(this.deps.lanes?.resident(w.repo, w.action));
    const agent = lane ? this.enqueueLane({ ...w, note }) : this.enqueue({ ...w, note });
    this.db
      .prepare("UPDATE work SET job_id = ?, error = ?, updated_at = ? WHERE id = ?")
      .run(agent.id, `plain merge: ${outcome ?? "failed"}; handed to an agent`, Date.now(), w.id);
    return true;
  }

  /**
   * Keep the review when the PR's own changes did not move: the last review approved, the new
   * head is a merge whose first parent is the reviewed head, and the per-file changes against
   * the default branch match before and after, file status, names, modes and types included.
   * The approval is recorded for the new head, and the carry is a work row in the watch log. Any
   * doubt (a failed read, a patch GitHub leaves out, a truncated tree) means a new review.
   */
  private async carryReview(w: Work, base: string, now: number): Promise<Work | undefined> {
    const gh = this.deps.github;
    const last = this.reviewsFor(w.repo, w.number)[0];
    if (!gh || !w.sha || last?.verdict !== "approve" || last.sha === w.sha) return undefined;
    const key = `${w.repo}#${w.number}@${w.sha}`;
    if (this.noCarry.has(key)) return undefined;
    // A failed read is not remembered: the next pass compares again.
    const same = await this.ownChangesSame(gh, w.repo, last.sha, w.sha, base).catch(
      () => undefined,
    );
    if (same === false) this.noCarry.add(key);
    if (!same) return undefined;
    this.db
      .prepare(
        "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(w.repo, w.number, w.sha, last.harness, last.verdict, last.job_id, now);
    const carried: Work = {
      ...w,
      verdict: "act",
      rule: "carried",
      reason: `merge of ${base} only; the PR's own changes match ${last.sha.slice(0, 7)}, so its approval carries`,
      status: "done",
      job_id: last.job_id,
    };
    this.insert(carried);
    return carried;
  }

  /** Heads whose own changes were compared and differed, so the compare is not repeated. */
  private noCarry = new Set<string>();

  private async ownChangesSame(
    gh: GitHub,
    repo: string,
    from: string,
    to: string,
    base: string,
  ): Promise<boolean> {
    const commit = await gh.rest<{ parents?: { sha: string }[] }>(`/repos/${repo}/commits/${to}`);
    if (commit.parents?.length !== 2 || commit.parents[0]?.sha !== from) return false;
    type File = { filename: string; status?: string; previous_filename?: string; patch?: string };
    const own = async (head: string) => {
      const c = await gh.rest<{ files?: File[] }>(
        `/repos/${repo}/compare/${encodeURIComponent(base)}...${head}`,
      );
      const files = c.files ?? [];
      // GitHub lists at most 300 files and leaves out large or binary patches.
      if (files.length >= 300 || files.some((f) => f.patch === undefined)) return undefined;
      return {
        names: files.map((f) => f.filename),
        key: JSON.stringify(
          files
            .map((f) => [
              f.filename,
              f.status ?? "",
              f.previous_filename ?? "",
              (f.patch ?? "").replace(/^@@ [^@]* @@/gm, "@@"),
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        ),
      };
    };
    const [before, after] = await Promise.all([own(from), own(to)]);
    if (!before || !after || before.key !== after.key) return false;
    // A patch does not show a file's mode or type: a merge that drops an executable bit or turns
    // a file into a symlink keeps the same patch. Compare them from the trees of both heads.
    const modes = async (sha: string) => {
      const t = await gh.rest<{
        truncated?: boolean;
        tree?: { path: string; mode: string; type: string }[];
      }>(`/repos/${repo}/git/trees/${sha}`, { recursive: 1 });
      if (t.truncated || !t.tree) return undefined;
      return new Map(t.tree.map((e) => [e.path, `${e.type} ${e.mode}`]));
    };
    const [fromModes, toModes] = await Promise.all([modes(from), modes(to)]);
    if (!fromModes || !toModes) return false;
    return after.names.every((name) => fromModes.get(name) === toModes.get(name));
  }

  /** The live mergeability of a PR; a failed read waits for the next tick rather than failing. */
  private async gate(repo: string, n: number, sha: string): Promise<Gate> {
    const gh = this.deps.github;
    if (!gh) return { kind: "wait", reason: "no GitHub client" };
    return mergeGate(gh, repo, n, sha).catch((e: unknown) => ({
      kind: "wait" as const,
      reason: githubError(e).message,
    }));
  }

  /**
   * A merge that hit conflicts is not a failed attempt: it is retired with the reason, and the
   * PR goes to resolve_conflicts through the same rules as any other candidate. Once that
   * pushes, the new head is checked and reviewed before a merge is proposed again.
   */
  private async routeConflict(
    merge: Pick<Work, "repo" | "number" | "sha" | "title" | "url"> & { id?: string },
    reason: string,
    now: number,
    limits: Limits,
  ): Promise<Work[]> {
    const pr = this.pulls.get(`${merge.repo}#${merge.number}`);
    const action = pr && dependencyOf(pr.pull, this.me) ? "rebase_dependency" : "resolve_conflicts";
    const existing = this.open(merge.repo, action, merge.number);
    let fix: Work[] = [];
    if (pr && !existing) {
      const pull = { ...pr.pull, mergeable: "conflicting" as const };
      this.pulls.set(`${merge.repo}#${merge.number}`, { repo: pr.repo, pull });
      fix = await this.consider(
        {
          repo: pr.repo,
          action,
          dependency: dependencyOf(pull, this.me),
          number: merge.number,
          title: pull.title,
          url: pull.url,
          sha: pull.head_sha,
          harness: null,
          decision: decide(action, {
            me: this.me,
            repo: pr.repo,
            pull,
            active_jobs: this.activeJobs(merge.repo),
            failed_attempts: this.count(merge.repo, "resolve_conflicts", merge.number, "failed"),
            self_repo: selfRepo(),
            settings: this.overridesOf(merge.repo),
          }),
        },
        now,
        limits,
      );
    }
    const routed = fix.find((f) => f.action === action) ?? existing;
    const note = `${reason}, ${routed ? `${action} ${routed.status}` : `${action} not queued yet`}`;
    if (merge.id) return [this.retire(merge.id, note, now), ...fix];
    // A merge that was only a candidate is noted once, when its fix is recorded; until then
    // the next tick tries again.
    if (!fix.length) return [];
    const w: Work = {
      id: randomUUID(),
      repo: merge.repo,
      action: "merge_pr",
      number: merge.number,
      title: merge.title,
      url: merge.url,
      sha: merge.sha,
      harness: null,
      verdict: "skip",
      rule: "mergeable",
      reason,
      status: "stale",
      job_id: null,
      error: note,
      created_at: now,
      updated_at: now,
    };
    this.insert(w);
    return [w, ...fix];
  }

  /** Retire work that no longer applies, keeping why on the row. */
  private retire(id: string, error: string, now = Date.now()): Work {
    this.db
      .prepare("UPDATE work SET status = 'stale', error = ?, updated_at = ? WHERE id = ?")
      .run(error, now, id);
    return this.get(id) as Work;
  }

  /**
   * The direct steps, no agent: mark ready or merge through the GitHub API using an allowed
   * method, recorded as an action with its result. A merge's error is kept on the row; a
   * conflict or a moved head retires it instead of counting as a failed attempt.
   */
  private async perform(
    w: Work,
    limits?: Limits,
    confirmed = false,
    autoMerge = false,
  ): Promise<Work[]> {
    const gh = this.deps.github;
    const actions = this.deps.actions;
    const finish = (status: WorkStatus, error: string | null = null) =>
      this.db
        .prepare("UPDATE work SET status = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(status, error, Date.now(), w.id);
    if (!gh || !actions) {
      finish("proposed");
      return [];
    }
    const pr = this.pulls.get(`${w.repo}#${w.number}`);
    if (w.action === "merge_pr" && !w.release && pr?.pull.head_sha !== w.sha) {
      this.retire(
        w.id,
        pr ? moved(w.sha, pr.pull.head_sha) : "the pull request is not in the last look",
      );
      return [];
    }
    const a = actions.propose(
      w.action as "ready_pr" | "merge_pr" | "rebase_dependency",
      { repo: w.repo, number: w.number, sha: w.sha },
      `${w.action === "merge_pr" ? "Merge" : w.action === "rebase_dependency" ? "Request rebase" : "Mark ready"} ${w.repo}#${w.number}: ${w.title}`,
    );
    const done = await actions.confirm(a.id, async () => {
      if (!pr || pr.pull.head_sha !== w.sha)
        throw new Error("the pull request moved since the last look");
      if (w.action === "rebase_dependency") {
        const fresh = await gh.rest<{ head: { sha: string }; body: string }>(
          `/repos/${w.repo}/pulls/${w.number}`,
        );
        if (fresh.head.sha !== w.sha) throw new Error("head branch was modified");
        if (w.dependency?.bot === "dependabot")
          await gh.post(`/repos/${w.repo}/issues/${w.number}/comments`, {
            body: "@dependabot rebase",
          });
        else {
          const body = fresh.body.replace(/^(\s*[-*] \[) (\].*\brebase\b.*)$/im, "$1x$2");
          if (body === fresh.body && !/^\s*[-*] \[x\].*\brebase\b/im.test(body))
            throw new Error("Renovate rebase checkbox was not found");
          if (body !== fresh.body)
            await gh.request("PATCH", `/repos/${w.repo}/pulls/${w.number}`, { body });
        }
        return { rebased: true };
      }
      if (w.dependency && w.action === "merge_pr") {
        const latest = await gh.dashboard([w.repo]);
        const repo = latest.find((r) => `${r.owner}/${r.name}` === w.repo);
        const fresh = repo?.pulls.find((p) => p.number === w.number);
        if (!fresh || fresh.head_sha !== w.sha) throw new Error("head branch was modified");
        if (
          !dependencyOf(fresh, this.me) ||
          fresh.draft ||
          fresh.commits === 0 ||
          fresh.mergeable !== "mergeable" ||
          fresh.review === "changes_requested" ||
          !(
            fresh.checks === "success" ||
            (fresh.checks === "none" && this.checkOf(w.repo, w.number, w.sha)?.result === "pass")
          )
        )
          throw new Error("dependency checks are not passing or PR is not mergeable");
        const decision = decide("merge_pr", {
          me: this.me,
          repo: repo as RepoStatus,
          pull: fresh,
          active_jobs: 0,
          failed_attempts: 0,
          self_repo: selfRepo(),
        });
        if (
          decision.verdict === "skip" ||
          (!confirmed && decision.verdict !== "act") ||
          (autoMerge && decision.rule !== "public-repo") ||
          JSON.stringify(dependencyOf(fresh, this.me)) !== JSON.stringify(w.dependency)
        )
          throw new Error("dependency update requires a current confirmation");
        const gate = await mergeGate(gh, w.repo, w.number, w.sha);
        if (gate.kind !== "ok")
          throw new Error(
            gate.kind === "moved"
              ? "head branch was modified"
              : gate.kind === "conflict"
                ? "GitHub 405 for dependency merge: merge conflicts"
                : gate.reason,
          );
        if (autoMerge && confirmed) {
          const settings = await gh.rest<{ allow_auto_merge?: boolean }>(`/repos/${w.repo}`);
          if (settings.allow_auto_merge) {
            const method = await pickMergeMethod(gh, w.repo);
            await enableAutoMerge(gh, { repo: w.repo, number: w.number, sha: w.sha, method });
            return { auto_merge: true, method };
          }
        }
      }
      if (w.release) {
        if (w.action === "merge_pr" && !confirmed)
          throw new Error("release merges require confirmation");
        const latest = await gh.dashboard([w.repo]);
        const candidates = plan(
          { repos: latest, error: null, fetched_at: Date.now() },
          {
            me: this.me,
            activeJobs: () => 0,
            failedAttempts: () => 0,
            reviewOf: (repo, n, sha) => this.reviewOf(repo, n, sha),
            checkOf: (repo, n, sha) => this.checkOf(repo, n, sha),
            releaseCheckOf: (repo, n, sha, base) => this.releaseCheckOf(repo, n, sha, base),
            harnesses: this.harnesses(),
            settingsOf: (repo) => this.overridesOf(repo),
          },
        );
        const candidate = candidates.find((c) => c.number === w.number && c.action === w.action);
        const fresh = latest.flatMap((r) => r.pulls).find((p) => p.number === w.number);
        if (
          !candidate?.release ||
          !fresh ||
          candidate.decision.verdict === "skip" ||
          candidate.sha !== w.sha ||
          JSON.stringify(candidate.release) !== JSON.stringify(w.release)
        )
          throw new Error(
            "release changed or is no longer eligible; refresh and confirm the current card",
          );
        if (fresh.checks !== "success" && fresh.checks !== "none")
          throw new Error("release checks are not passing");
        if (fresh.mergeable !== "mergeable" || fresh.review === "changes_requested")
          throw new Error("release is not mergeable");
        if (w.action === "merge_pr" && candidate.release.pending.length)
          throw new Error("approved PRs are pending; merge them first and regenerate the release");
      }
      if (w.action === "ready_pr") {
        const [owner, name] = w.repo.split("/");
        const found = await gh.graphql<{ repository: { pullRequest: { id: string } } }>(
          "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }",
          { owner, name, number: w.number },
        );
        await gh.graphql(
          "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
          { id: found.repository.pullRequest.id },
        );
        return { ready: true };
      }
      if (!w.release && !w.dependency) {
        const review = this.reviewOf(w.repo, w.number, w.sha);
        if (review?.verdict !== "approve") throw new Error("no approving review of this head");
      }
      const settings = this.settingsOf(w.repo, pr.repo.private);
      const prefer = settings.merge_method === "auto" ? undefined : settings.merge_method;
      // Auto: GitHub merges once its required checks pass. Not in fio's own repo, whose deploy
      // follows a merge fio sees land, and not for a release, which is merged on confirmation.
      if (
        settings.merge === "auto" &&
        !w.release &&
        w.repo !== selfRepo() &&
        (await autoMergeAvailable(gh, w.repo, pr.pull.base_branch || pr.repo.default_branch).catch(
          () => false,
        ))
      ) {
        const method = await pickMergeMethod(gh, w.repo, prefer);
        try {
          await enableAutoMerge(gh, { repo: w.repo, number: w.number, sha: w.sha, method });
          return { merged: false, auto_merge: true, method };
        } catch (e) {
          // GitHub refuses auto-merge on a PR that can merge now; merge it directly.
          if (!autoMergeRefusedAsClean(e)) throw e;
        }
      }
      const merged = await mergePull(gh, { repo: w.repo, number: w.number, sha: w.sha, prefer });
      if (settings.delete_branch === "on")
        await gh
          .request("DELETE", `/repos/${w.repo}/git/refs/heads/${pr.pull.branch}`)
          .catch(() => {});
      return { merged: merged.merged, sha: merged.sha, method: merged.method };
    });
    if (done?.status === "done") {
      finish("done");
      if (w.action === "merge_pr" && done.result?.merged)
        this.deps.afterMerge?.({
          repo: w.repo,
          number: w.number,
          sha: String(done.result.sha ?? ""),
          release: w.release,
        });
      return [];
    }
    const e = githubError(done?.error ?? "unknown error");
    if (w.action === "merge_pr" && !w.release && isConflict(e))
      return (await this.routeConflict(w, e.message, Date.now(), limits ?? newLimits())).slice(1);
    if (w.action === "merge_pr" && isMoved(e)) {
      this.retire(w.id, `${e.message}${AGAIN}`);
      return [];
    }
    finish("failed", e.message);
    return [];
  }

  checkOf(repo: string, n: number, sha: string): Check | undefined {
    return this.db
      .prepare(
        "SELECT * FROM checks WHERE repo = ? AND number = ? AND sha = ? ORDER BY at DESC LIMIT 1",
      )
      .get(repo, n, sha) as Check | undefined;
  }

  /** fio's own check results on a commit of a repo, newest first. */
  checksAt(repo: string, sha: string): Check[] {
    return this.db
      .prepare("SELECT * FROM checks WHERE repo = ? AND sha = ? ORDER BY at DESC")
      .all(repo, sha) as Check[];
  }

  /** fio's own review verdicts on a pull request, every head, newest first. */
  reviewsFor(repo: string, n: number): Review[] {
    return this.db
      .prepare("SELECT * FROM reviews WHERE repo = ? AND number = ? ORDER BY at DESC")
      .all(repo, n) as Review[];
  }

  /** A finished check job records pass or fail against the head it checked. */
  recordCheck(jobId: string, done: string): Check | undefined {
    const w = this.db
      .prepare("SELECT * FROM work WHERE job_id = ? AND action = 'check_pr'")
      .get(jobId) as Work | undefined;
    if (!w) return undefined;
    const result = checkResult(done);
    if (!result) return undefined;
    const c: Check = {
      repo: w.repo,
      number: w.number,
      sha: w.sha,
      result,
      job_id: jobId,
      at: Date.now(),
    };
    this.db
      .prepare(
        "INSERT INTO checks (repo, number, sha, result, job_id, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(c.repo, c.number, c.sha, c.result, c.job_id, c.at);
    return c;
  }

  releaseCheckOf(
    repo: string,
    n: number,
    sha: string,
    base: string,
  ): { result: string; summary: string } | undefined {
    return this.db
      .prepare(
        "SELECT result, summary FROM release_checks WHERE repo = ? AND number = ? AND sha = ? AND base = ? ORDER BY at DESC, rowid DESC LIMIT 1",
      )
      .get(repo, n, sha, base) as { result: string; summary: string } | undefined;
  }

  recordReleaseCheck(jobId: string, done: string) {
    const row = this.db
      .prepare("SELECT * FROM work WHERE job_id = ? AND action = 'check_release'")
      .get(jobId);
    if (!row) return;
    const w = workRow(row);
    const result = /^\s*RELEASE:[ \t]*pass[ \t]*(?:\r?\n|$)/i.test(done) ? "pass" : "fail";
    this.db
      .prepare(
        "INSERT INTO release_checks (repo, number, sha, base, result, summary, job_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(w.repo, w.number, w.sha, w.release?.base_sha ?? "", result, done, jobId, Date.now());
  }

  private approving = new Map<string, Promise<Work | undefined>>();

  approve(id: string, autoMerge = false): Promise<Work | undefined> {
    const pending = this.approving.get(id);
    if (pending) return pending;
    const result = this.approveOne(id, autoMerge).finally(() => this.approving.delete(id));
    this.approving.set(id, result);
    return result;
  }

  private async approveOne(id: string, autoMerge: boolean): Promise<Work | undefined> {
    const w = this.get(id);
    if (w?.status !== "proposed") return w;
    if (w.release && this.last) {
      const current = this.last.candidates.find(
        (c) =>
          `${c.repo.owner}/${c.repo.name}` === w.repo &&
          c.number === w.number &&
          c.action === w.action,
      );
      if (
        !current ||
        current.sha !== w.sha ||
        JSON.stringify(current.release) !== JSON.stringify(w.release)
      ) {
        this.db
          .prepare("UPDATE work SET status = 'stale', updated_at = ? WHERE id = ?")
          .run(Date.now(), id);
        return this.get(id);
      }
    }
    if (w.action === "merge_pr" && !w.release && this.deps.github && this.deps.actions) {
      const gate = await this.gate(w.repo, w.number, w.sha);
      if (gate.kind === "wait") {
        // Still a proposal: Go again once GitHub has an answer.
        this.db
          .prepare("UPDATE work SET error = ?, updated_at = ? WHERE id = ?")
          .run(`not merged: ${gate.reason}`, Date.now(), id);
        return this.get(id);
      }
      if (gate.kind === "moved") return this.retire(id, `${gate.reason}${AGAIN}`);
      if (gate.kind === "refused") return this.retire(id, `not merged: ${gate.reason}`);
      if (gate.kind === "conflict") {
        await this.routeConflict(w, gate.reason, Date.now(), newLimits());
        return this.get(id);
      }
    }
    // Held: still a proposal, with the reason shown; Go again once it is free.
    const held = this.busy(w.repo, w.number)
      ? `a job for #${w.number} is active`
      : w.action === "implement_issue"
        ? this.areaBusy(w.repo, w.number)
        : undefined;
    if (held) {
      this.db
        .prepare("UPDATE work SET error = ?, updated_at = ? WHERE id = ?")
        .run(`waiting: ${held}`, Date.now(), id);
      return this.get(id);
    }
    if (DIRECT.includes(w.action)) {
      this.db
        .prepare("UPDATE work SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?")
        .run(Date.now(), id);
      await this.perform(w, newLimits(), true, autoMerge);
      return this.get(id);
    }
    const job = this.dispatch(w, Boolean(this.deps.lanes?.resident(w.repo, w.action)));
    this.db
      .prepare(
        "UPDATE work SET status = 'queued', job_id = ?, error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(job.id, Date.now(), id);
    return this.get(id);
  }

  /** Only the displayed proposal ids are authorized; later updates are not swept in. */
  async approveDependencies(ids: string[]): Promise<Work[]> {
    const work = ids.map((id) => this.get(id));
    if (
      !work.length ||
      work.some(
        (w) =>
          w?.status !== "proposed" ||
          w.action !== "merge_pr" ||
          !w.dependency ||
          w.dependency.major ||
          !w.dependency.versions.length ||
          w.rule !== "public-repo" ||
          w.repo !== work[0]?.repo,
      )
    )
      throw new Error("expected dependency merge proposals from one repository");
    const results: Work[] = [];
    for (const id of ids) {
      const result = await this.approve(id, true);
      if (result) results.push(result);
    }
    return results;
  }

  dismiss(id: string): Work | undefined {
    this.db
      .prepare(
        "UPDATE work SET status = 'dismissed', updated_at = ? WHERE id = ? AND status = 'proposed'",
      )
      .run(Date.now(), id);
    return this.get(id);
  }

  get(id: string): Work | undefined {
    const row = this.db.prepare("SELECT * FROM work WHERE id = ?").get(id);
    return row ? workRow(row) : undefined;
  }

  /**
   * Whether the issue or pull request behind a proposal is still open, by a direct lookup.
   * Gone (404) or closed means no. Without a GitHub client the plan is the only evidence, so
   * the answer is no; on any other failure the proposal is kept.
   */
  private async stillOpen(w: Work): Promise<boolean> {
    const gh = this.deps.github;
    if (!gh) return false;
    try {
      const item = await gh.rest<{ state?: string }>(`/repos/${w.repo}/issues/${w.number}`);
      return item.state === "open";
    } catch (e) {
      return !(e instanceof Error && / 404 /.test(e.message));
    }
  }

  /** Every open proposal, newest first, with no window. */
  proposals(): Work[] {
    return this.db
      .prepare("SELECT * FROM work WHERE status = 'proposed' ORDER BY updated_at DESC")
      .all()
      .map(workRow);
  }

  /** The open proposal whose id starts with the prefix, among all of them. */
  findProposal(prefix: string): Work | undefined {
    if (!prefix) return undefined;
    return this.proposals().find((w) => w.id.startsWith(prefix));
  }

  list(limit = 50): Work[] {
    return this.db
      .prepare(
        `SELECT * FROM work ORDER BY CASE status WHEN 'proposed' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`,
      )
      .all(limit)
      .map(workRow);
  }

  /** Cold jobs queued or running for the repo; a resident lane has its own slot. */
  /** When work on this item last finished done, if ever. */
  private lastDone(repo: string, action: Action, n: number): number | undefined {
    const row = this.db
      .prepare(
        "SELECT MAX(updated_at) AS at FROM work WHERE repo = ? AND action = ? AND number = ? AND status = 'done'",
      )
      .get(repo, action, n) as { at: number | null } | undefined;
    return row?.at ?? undefined;
  }

  private activeJobs(repo: string): number {
    return [
      ...this.jobs.list({ project: repo, status: "running" }),
      ...this.jobs.list({ project: repo, status: "queued" }),
    ].filter((j) => j.kind !== "lane").length;
  }

  /** Room in the repo's lane mailbox: no lane job waiting, or one with fewer than a batch. */
  private laneRoom(repo: string): boolean {
    const queued = this.jobs.queuedLane(repo);
    return !queued || ((queued.input.items as unknown[]) ?? []).length < LANE_BATCH;
  }

  /** The lane item for a piece of work: what the lane's session needs to do it. */
  private laneItem(w: Work & { note?: string }) {
    return {
      work_id: w.id,
      areas: this.areasFor(w.repo, w.number),
      action: w.action,
      number: w.number,
      title: w.title,
      url: w.url,
      sha: w.sha,
      prompt: workPrompt(w),
      decision: { rule: w.rule, reason: w.reason },
      pass: w.pass ?? "",
    };
  }

  /**
   * Put a piece of work in the repo's lane mailbox: the waiting lane job when it has room,
   * else a new lane job. The worker's lane drains one job at a time per repo.
   */
  private enqueueLane(w: Work & { note?: string }) {
    const item = this.laneItem(w);
    const queued = this.jobs.queuedLane(w.repo);
    if (queued && ((queued.input.items as unknown[]) ?? []).length < LANE_BATCH) {
      const joined = this.jobs.appendLaneItem(queued.id, item);
      if (joined) return joined;
    }
    return this.jobs.enqueue({
      project: w.repo,
      kind: "lane",
      input: { repo: w.repo, items: [item] },
      needs: { repos: [w.repo], credentials: ["gh"] },
    });
  }

  /** Harnesses a live worker can run; every harness when no worker has been seen, so work still queues. */
  harnesses(): Harness[] {
    const live = this.jobs.availableHarnesses() as Harness[];
    return live.length ? live : [...HARNESSES];
  }

  private enqueue(w: Work & { note?: string }) {
    if (w.action === "check_pr") {
      const pr = this.pulls.get(`${w.repo}#${w.number}`);
      return this.jobs.enqueue({
        project: w.repo,
        kind: "check",
        input: {
          repo: w.repo,
          branch: pr?.pull.branch ?? "",
          sha: w.sha,
          action: w.action,
          number: w.number,
          pass: w.pass ?? "",
        },
        needs: { repos: [w.repo] },
      });
    }
    // The lifecycle's choice (a review by the other harness) comes first, then the repo's.
    const pr = this.pulls.get(`${w.repo}#${w.number}`);
    const setting = this.settingsOf(w.repo, pr?.repo.private ?? this.privateOf(w.repo)).harness;
    const harness =
      chooseHarness(
        this.harnesses(),
        this.jobs.harnessUsage(monthStart()),
        w.harness ?? (setting === "round-robin" ? undefined : setting),
      ) ?? "claude-code";
    return this.jobs.enqueue({
      project: w.repo,
      kind: harness,
      harness,
      input: {
        repo: w.repo,
        prompt: workPrompt(w),
        areas: this.areasFor(w.repo, w.number),
        action: w.action,
        number: w.number,
        sha: w.sha,
        profile: profileFor(w.action, this.count(w.repo, w.action, w.number, "failed")),
        decision: { rule: w.rule, reason: w.reason },
        pass: w.pass ?? "",
      },
      needs: { repos: [w.repo], credentials: ["gh", harness === "codex" ? "codex" : "claude"] },
    });
  }

  private overridesOf(repo: string): RepoOverrides {
    return this.deps.settings?.overrides(repo) ?? {};
  }

  private settingsOf(repo: string, isPrivate: boolean): RepoSettings {
    return resolveSettings(this.overridesOf(repo), isPrivate);
  }

  /** From the last look; a repo not in it counts as public, whose defaults ask more. */
  private privateOf(repo: string): boolean {
    for (const { repo: r } of this.pulls.values())
      if (`${r.owner}/${r.name}` === repo) return r.private;
    return (
      this.last?.candidates.find((c) => `${c.repo.owner}/${c.repo.name}` === repo)?.repo.private ??
      false
    );
  }

  /** Latest verdict per harness on exactly this head, including disagreements. */
  private reviewsOf(repo: string, n: number, sha: string): Review[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM reviews WHERE repo = ? AND number = ? AND sha = ? ORDER BY at DESC, rowid DESC",
      )
      .all(repo, n, sha) as Review[];
    return rows.filter((r, i) => rows.findIndex((other) => other.harness === r.harness) === i);
  }

  reviewOf(repo: string, n: number, sha: string): Review | undefined {
    return this.db
      .prepare(
        "SELECT * FROM reviews WHERE repo = ? AND number = ? AND sha = ? ORDER BY at DESC LIMIT 1",
      )
      .get(repo, n, sha) as Review | undefined;
  }

  /** A finished review job records its verdict against the head commit it looked at. */
  recordReview(jobId: string, harness: string, done: string): Review | undefined {
    const w = this.db
      .prepare("SELECT * FROM work WHERE job_id = ? AND action = 'review_pr'")
      .get(jobId) as Work | undefined;
    if (!w) return undefined;
    const verdict = reviewVerdict(done);
    if (!verdict) return undefined;
    const review: Review = {
      repo: w.repo,
      number: w.number,
      sha: w.sha,
      harness,
      verdict,
      job_id: jobId,
      at: Date.now(),
    };
    this.db
      .prepare(
        "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        review.repo,
        review.number,
        review.sha,
        review.harness,
        review.verdict,
        review.job_id,
        review.at,
      );
    return review;
  }

  private open(repo: string, action: Action, n: number): Work | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM work WHERE repo = ? AND action = ? AND number = ? AND status IN ('queued', 'proposed') LIMIT 1",
      )
      .get(repo, action, n);
    return row ? workRow(row) : undefined;
  }

  /** Active cold jobs and individual lane items, including retries without a work row. */
  private activeItems(repo: string): Record<string, unknown>[] {
    return [
      ...this.jobs.list({ project: repo, status: "queued", limit: -1 }),
      ...this.jobs.list({ project: repo, status: "running", limit: -1 }),
    ].flatMap((job) =>
      job.kind === "lane" ? ((job.input.items ?? []) as Record<string, unknown>[]) : [job.input],
    );
  }

  private areasFor(repo: string, n: number): string[] {
    const snapshot = this.last?.candidates.find(
      (c) => `${c.repo.owner}/${c.repo.name}` === repo,
    )?.repo;
    return (
      snapshot?.issues
        .find((issue) => issue.number === n)
        ?.labels.filter((l) => l.startsWith("area/")) ?? []
    );
  }

  /**
   * Open PRs and active implementations reserve every area they carry. fio's own PRs carry no
   * labels, so a PR also holds the areas of the issues that link to it. Returns what holds the
   * first occupied area, or undefined when none is.
   */
  private areaBusy(repo: string, n: number): string | undefined {
    const areas = this.areasFor(repo, n);
    if (!areas.length) return undefined;
    const occupied = new Map<string, string>();
    const hold = (labels: string[], by: string) => {
      for (const label of labels)
        if (label.startsWith("area/") && !occupied.has(label)) occupied.set(label, by);
    };
    for (const { repo: r, pull } of this.pulls.values()) {
      if (`${r.owner}/${r.name}` === repo) hold(pull.labels, `#${pull.number}`);
    }
    const snapshot = this.last?.candidates.find(
      (c) => `${c.repo.owner}/${c.repo.name}` === repo,
    )?.repo;
    for (const issue of snapshot?.issues ?? []) {
      if (issue.number === n || !issue.linked_prs.length) continue;
      hold(issue.labels, issue.linked_prs.map((p) => `#${p}`).join(", "));
    }
    for (const item of this.activeItems(repo)) {
      if (item.action !== "implement_issue") continue;
      const labels =
        (item.areas as string[] | undefined) ?? this.areasFor(repo, Number(item.number));
      hold(labels, `the implementation of #${item.number}`);
    }
    const area = areas.find((a) => occupied.has(a));
    return area ? `${area} held by ${occupied.get(area)}` : undefined;
  }

  /** Whether an act for this issue or PR is queued or running, whatever the action. */
  private busy(repo: string, n: number): boolean {
    return (
      this.activeItems(repo).some((item) => item.number === n) ||
      Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM work WHERE repo = ? AND number = ? AND status = 'queued' AND action NOT IN ('ready_pr', 'merge_pr') LIMIT 1",
          )
          .get(repo, n),
      )
    );
  }

  private count(
    repo: string,
    action: Action | undefined,
    n: number | undefined,
    status: WorkStatus,
    since = 0,
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM work WHERE repo = ? AND status = ? AND updated_at >= ?
         AND (? IS NULL OR action = ?) AND (? IS NULL OR number = ?)`,
      )
      .get(repo, status, since, action ?? null, action ?? null, n ?? null, n ?? null) as {
      c: number;
    };
    return row.c;
  }

  private insert(w: Work) {
    this.db
      .prepare(
        `INSERT INTO work (id, repo, action, number, title, url, sha, harness, verdict, rule, reason, status, job_id, error, created_at, updated_at, release, release_check, dependency, context, pass)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        w.id,
        w.repo,
        w.action,
        w.number,
        w.title,
        w.url,
        w.sha,
        w.harness,
        w.verdict,
        w.rule,
        w.reason,
        w.status,
        w.job_id,
        w.error,
        w.created_at,
        w.updated_at,
        w.release ? JSON.stringify(w.release) : null,
        w.release_check ?? null,
        w.dependency ? JSON.stringify(w.dependency) : null,
        w.status === "proposed" && w.context ? JSON.stringify(w.context) : null,
        w.pass ?? null,
      );
  }

  private jobFinished(jobId: string, status: WorkStatus) {
    this.db
      .prepare("UPDATE work SET status = ?, updated_at = ? WHERE job_id = ? AND status = 'queued'")
      .run(status, Date.now(), jobId);
    // A fix of failing checks, done or not, invalidates fio's own verdict on that head: the
    // next tick checks again rather than queuing another fix on a stale result.
    const w = this.db
      .prepare("SELECT repo, number, sha FROM work WHERE job_id = ? AND action = 'fix_checks'")
      .get(jobId) as { repo: string; number: number; sha: string } | undefined;
    if (w)
      this.db
        .prepare("DELETE FROM checks WHERE repo = ? AND number = ? AND sha = ?")
        .run(w.repo, w.number, w.sha);
  }
}

function workRow(row: Record<string, unknown>): Work {
  return {
    ...row,
    dependency: row.dependency ? JSON.parse(String(row.dependency)) : undefined,
    release: row.release ? JSON.parse(String(row.release)) : undefined,
    release_check: row.release_check ?? undefined,
    context:
      row.status !== "proposed"
        ? undefined
        : row.context
          ? JSON.parse(String(row.context))
          : {
              ...proposalGuidance(String(row.action), String(row.rule), String(row.reason)),
              observed_at: Number(row.updated_at),
              sha: String(row.sha),
              summary: "Target facts will refresh on the next watch tick.",
              facts: [],
              recommendation: null,
              related: [],
            },
    pass: row.pass ?? undefined,
  } as Work;
}
