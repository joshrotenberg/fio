/**
 * Where work runs. The capo stays in one place; only jobs move. A `Runner` executes work in
 * one place (this process, on behalf of a worker); `Runners` is the registry that places it.
 * The queue itself holds jobs as data (`src/shared/jobs.ts`); a `Work` item is what a worker
 * builds from a claimed job and its kind.
 */

import type { JobNeeds, Place } from "../../shared/jobs.ts";

export type { JobNeeds, Place };

export type JobEvent =
  | { type: "progress"; text: string }
  | { type: "text"; text: string }
  | { type: "usage"; provider: string; model: string; input_tokens: number; output_tokens: number };

export type JobContext = {
  signal: AbortSignal;
  emit: (e: JobEvent) => void;
};

/** A unit of work for a runner: a claimed job bound to the function that does it. */
export type Work<R = unknown> = {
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
  run<R>(work: Work<R>): JobHandle<R>;
  list(): JobRecord[];
}
