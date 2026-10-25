import type { Job } from "../shared/jobs.ts";
import type { JobStore } from "./jobs.ts";

/**
 * Deploy on merge: when a pull request on fio's own repo merges, the capo queues a `deploy`
 * job for itself, run by a worker with the sprite CLI. Off unless FIO_DEPLOY_SPRITE names the
 * Sprite to deploy to.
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

/**
 * The deploy job for a merge, or null when the merge is not on fio's repo or a deploy is
 * already queued (it builds the default branch when it runs, so it covers this merge too).
 */
export function queueDeploy(
  jobs: JobStore,
  cfg: DeployConfig | null,
  merged: { repo: string; number: number; sha: string },
): Job | null {
  if (!cfg || merged.repo !== cfg.repo) return null;
  if (jobs.list({ status: "queued", project: cfg.repo }).some((j) => j.kind === "deploy"))
    return null;
  return jobs.enqueue({
    project: cfg.repo,
    kind: "deploy",
    input: {
      repo: cfg.repo,
      sprite: cfg.sprite,
      sha: merged.sha,
      pr: merged.number,
      reason: `${merged.repo}#${merged.number} merged`,
      env: cfg.env,
    },
    needs: { repos: [cfg.repo], credentials: ["sprite"] },
  });
}
