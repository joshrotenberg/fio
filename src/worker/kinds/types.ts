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
};

/** One kind of work a worker can do. The input shape is the kind's own; the report is shared. */
export type JobKind = {
  name: string;
  /** Needs implied by the input, merged with what the job declared. */
  needs?: (input: Record<string, unknown>) => JobNeeds;
  run: (input: Record<string, unknown>, ctx: KindContext) => Promise<JobReportInput>;
};

export function tail(lines: string[], n: number): string {
  return lines.slice(-n).join("\n");
}
