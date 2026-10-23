/**
 * Where a job runs. The capo stays in one place; only jobs move. A `Runner` is one place
 * (this machine, a Mac worker, a Sprite); `Runners` is the registry that places a job.
 */

export type Place = "local" | "sprite";

/** What a job declares about itself, so placement can decide where it may run. */
export type JobNeeds = {
  /** Repos it must read or write on disk, as owner/name. */
  repos?: string[];
  /** Credentials it needs available where it runs: "gh", "claude", "anthropic", "openai". */
  credentials?: string[];
  /** It must not share a machine with other work (untrusted code, heavy builds). */
  isolation?: boolean;
  /** Rough expected wall time in seconds. */
  duration?: number;
};

export type JobEvent =
  | { type: "progress"; text: string }
  | { type: "text"; text: string }
  | { type: "usage"; provider: string; model: string; input_tokens: number; output_tokens: number };

export type JobContext = {
  signal: AbortSignal;
  emit: (e: JobEvent) => void;
};

/** A unit of work for a runner: the body is a plain function so tests inject anything. */
export type Job<R = unknown> = {
  id: string;
  kind: string;
  task: string;
  needs?: JobNeeds;
  body: (ctx: JobContext) => Promise<R>;
};

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type JobRecord = {
  id: string;
  kind: string;
  task: string;
  place: Place;
  runner: string;
  status: JobStatus;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
};

export type JobHandle<R = unknown> = {
  id: string;
  place: Place;
  runner: string;
  events: AsyncIterable<JobEvent>;
  result: Promise<R>;
  cancel: () => void;
};

export type Capacity = {
  cpus: number;
  /** Free memory in megabytes, as measured where the runner is, not assumed. */
  free_mb: number;
  /** Jobs this runner will run at once; others queue. */
  max_jobs: number;
  running: number;
  queued: number;
};

export interface Runner {
  readonly id: string;
  readonly place: Place;
  /** Which needs this runner can satisfy right now. */
  can(needs: JobNeeds | undefined): boolean;
  capacity(): Capacity;
  run<R>(job: Job<R>): JobHandle<R>;
  list(): JobRecord[];
}
