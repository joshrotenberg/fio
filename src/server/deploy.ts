import type { Job } from "../shared/jobs.ts";
import type { GitHub } from "./github.ts";
import type { JobStore } from "./jobs.ts";

/**
 * Deploy once merges settle: when the default branch of fio's own repo is ahead of the deployed
 * commit and no merge has landed for a settle window, the capo queues a `deploy` job for itself,
 * run by a worker with the sprite CLI. Off unless FIO_DEPLOY_SPRITE names the Sprite.
 */
export type DeployConfig = {
  /** The repo fio itself is built from, as owner/name. */
  repo: string;
  /** The Sprite the capo runs on. */
  sprite: string;
  /** The capo's own settings, passed to deploy.sh so the new version keeps them. */
  env: Record<string, string>;
};

/** Settings deploy.sh passes through to the service, FIO_DEPLOY_SPRITE among them. */
export const DEPLOY_ENV = [
  "FIO_REPOS",
  "FIO_CAPO_PROVIDER",
  "FIO_WATCH_MINUTES",
  "FIO_SPRITE_WORKERS",
  "FIO_SUMMARIZE_EVERY",
  "FIO_CONTEXT_BUDGET",
  "FIO_DEPLOY_SPRITE",
];

export function deployConfig(env: NodeJS.ProcessEnv = process.env): DeployConfig | null {
  const sprite = env.FIO_DEPLOY_SPRITE?.trim();
  if (!sprite) return null;
  return {
    repo: env.FIO_SELF_REPO?.trim() || "joshrotenberg/fio",
    sprite,
    env: Object.fromEntries(DEPLOY_ENV.flatMap((k) => (env[k] ? [[k, String(env[k])]] : []))),
  };
}

/** What the compare API returns, reduced to what a deploy needs. */
type Compare = {
  ahead_by?: number;
  commits?: { sha: string; commit: { message: string; committer?: { date?: string } | null } }[];
};

/** The pull request a commit message on the default branch came from, squash or merge commit. */
export function prOf(message: string): number | null {
  const first = message.split("\n")[0] ?? "";
  const m = /\(#(\d+)\)\s*$/.exec(first) ?? /^Merge pull request #(\d+)/.exec(first);
  return m ? Number(m[1]) : null;
}

/**
 * Decides deploys on the watch tick. A merge on fio's repo only restarts the settle window; a
 * tick queues one deploy of the default branch when it is ahead of the deployed commit, the
 * newest merge (seen here or on GitHub) is older than the window, and no deploy is queued or
 * running. A head a deploy job already tried is not queued again, so a failing deploy does not
 * repeat every tick; the next merge moves the head and tries again.
 */
export class Deployer {
  private jobs: JobStore;
  private cfg: DeployConfig | null;
  private github: GitHub;
  private deployed: () => string | null;
  private branch: string;
  private settleMs: number;
  private lastMerge = 0;

  constructor(
    jobs: JobStore,
    cfg: DeployConfig | null,
    o: { github: GitHub; deployed: () => string | null; branch?: string; settleMs?: number },
  ) {
    this.jobs = jobs;
    this.cfg = cfg;
    this.github = o.github;
    this.deployed = o.deployed;
    this.branch = o.branch ?? "main";
    this.settleMs = o.settleMs ?? 10 * 60_000;
  }

  /** A merge anywhere fio saw it; one on fio's repo starts the settle window again. */
  merged(merged: { repo: string }, now = Date.now()): void {
    if (this.cfg && merged.repo === this.cfg.repo) this.lastMerge = now;
  }

  /** The deploy this tick queued, or null with nothing to ship yet. */
  async tick(now = Date.now()): Promise<Job | null> {
    const cfg = this.cfg;
    const commit = this.deployed();
    if (!cfg || !commit || !this.github.configured) return null;
    if (now - this.lastMerge < this.settleMs) return null;
    const active = [
      ...this.jobs.list({ status: "queued", project: cfg.repo }),
      ...this.jobs.list({ status: "running", project: cfg.repo }),
    ];
    if (active.some((j) => j.kind === "deploy")) return null;
    let cmp: Compare;
    try {
      cmp = await this.github.rest<Compare>(
        `/repos/${cfg.repo}/compare/${commit}...${this.branch}`,
      );
    } catch (e) {
      console.error(`deploy: comparing ${commit.slice(0, 7)} to ${this.branch}: ${e}`);
      return null;
    }
    const commits = cmp.commits ?? [];
    const head = commits.at(-1)?.sha;
    if (!cmp.ahead_by || !head) return null;
    const newest = Math.max(
      0,
      ...commits.map((c) => Date.parse(c.commit.committer?.date ?? "") || 0),
    );
    if (now - newest < this.settleMs) return null;
    if (
      this.jobs.list({ project: cfg.repo }).some((j) => j.kind === "deploy" && j.input.sha === head)
    )
      return null;
    const prs = [...new Set(commits.flatMap((c) => prOf(c.commit.message) ?? []))];
    const n = cmp.ahead_by;
    return this.jobs.enqueue({
      project: cfg.repo,
      kind: "deploy",
      input: {
        repo: cfg.repo,
        sprite: cfg.sprite,
        sha: head,
        ...(prs.length ? { pr: prs[prs.length - 1], prs } : {}),
        reason: `${this.branch} is ${n} commit${n === 1 ? "" : "s"} ahead of ${commit.slice(0, 7)}`,
        env: cfg.env,
      },
      needs: { repos: [cfg.repo], credentials: ["sprite"] },
    });
  }
}
