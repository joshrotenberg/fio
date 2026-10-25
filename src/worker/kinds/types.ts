import type { Job, JobEventInput, JobNeeds, JobReportInput } from "../../shared/jobs.ts";

export type KindContext = {
  job: Job;
  signal: AbortSignal;
  emit: (e: JobEventInput) => void;
  /** Absolute path of a repo checkout on this machine, or throws when it is not here. */
  repoPath: (repo: string) => string;
  dataDir: string;
  /** The work-style rules every agent gets, from skills/ in the fio checkout. */
  rules: string;
  /** Extra environment for the job's processes: build caches outside the worktree. */
  env: Record<string, string>;
  /** A call to the capo's API as this worker: the response body, or throws on an error status. */
  capo?: (method: string, path: string, body?: unknown) => Promise<unknown>;
};

/** One kind of work a worker can do. The input shape is the kind's own; the report is shared. */
export type JobKind = {
  name: string;
  /** Needs implied by the input, merged with what the job declared. */
  needs?: (input: Record<string, unknown>) => JobNeeds;
  run: (input: Record<string, unknown>, ctx: KindContext) => Promise<JobReportInput>;
  /**
   * The worktree a job of this kind works in, by key instead of job id: jobs with the same key
   * share one worktree. A lane keeps one per repo across its batches.
   */
  worktreeKey?: (input: Record<string, unknown>) => string;
  /** Keep the worktree when the job ends instead of removing it. */
  keepWorktree?: boolean;
};

export function tail(lines: string[], n: number): string {
  return lines.slice(-n).join("\n");
}
