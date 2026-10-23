import { cpus, freemem } from "node:os";
import type { Capacity, JobEvent, JobHandle, JobNeeds, JobRecord, Runner, Work } from "./types.ts";

export type LocalRunnerOptions = {
  id?: string;
  /** Concurrent jobs; the default leaves headroom on a machine without swap. */
  maxJobs?: number;
  /** Credentials present on this machine, e.g. ["gh", "claude"]. */
  credentials?: string[];
  /** Repos checked out on this machine, as owner/name. */
  repos?: string[];
  /** Toolchains installed here; "mise" means the rest can be installed. */
  tools?: string[];
  cpuCount?: () => number;
  freeMb?: () => number;
};

/**
 * Runs jobs in this process with a concurrency cap and a queue. The first `Runner`; the
 * same code becomes the Mac worker's implementation, and a Sprite runner will sit beside it.
 */
export class LocalRunner implements Runner {
  readonly id: string;
  readonly place = "local" as const;
  private maxJobs: number;
  private credentials: Set<string>;
  private repos: Set<string>;
  private tools: Set<string>;
  private cpuCount: () => number;
  private freeMb: () => number;
  private records = new Map<string, JobRecord>();
  private running = 0;
  private queue: { id: string; resolve: () => void }[] = [];

  constructor(o: LocalRunnerOptions = {}) {
    this.id = o.id ?? "local";
    this.cpuCount = o.cpuCount ?? (() => cpus().length);
    this.freeMb = o.freeMb ?? (() => Math.floor(freemem() / 1_048_576));
    this.maxJobs = o.maxJobs ?? Math.max(1, Math.min(4, Math.floor(this.cpuCount() / 2)));
    this.credentials = new Set(o.credentials ?? []);
    this.repos = new Set(o.repos ?? []);
    this.tools = new Set(o.tools ?? []);
  }

  can(needs: JobNeeds | undefined): boolean {
    if (!needs) return true;
    if (needs.isolation) return false;
    if (needs.credentials?.some((c) => !this.credentials.has(c))) return false;
    if (needs.repos?.some((r) => !this.repos.has(r))) return false;
    if (needs.tools?.some((t) => !this.tools.has(t)) && !this.tools.has("mise")) return false;
    return true;
  }

  capacity(): Capacity {
    return {
      cpus: this.cpuCount(),
      free_mb: this.freeMb(),
      max_jobs: this.maxJobs,
      running: this.running,
      queued: this.queue.length,
    };
  }

  list(): JobRecord[] {
    return [...this.records.values()];
  }

  run<R>(job: Work<R>): JobHandle<R> {
    const record: JobRecord = {
      id: job.id,
      kind: job.kind,
      task: job.task,
      place: this.place,
      runner: this.id,
      status: "queued",
      started_at: null,
      finished_at: null,
      error: null,
    };
    this.records.set(job.id, record);
    const abort = new AbortController();
    const buffer: JobEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const emit = (e: JobEvent) => {
      buffer.push(e);
      wake?.();
    };
    const finish = (status: JobRecord["status"], error: string | null) => {
      record.status = status;
      record.error = error;
      record.finished_at = Date.now();
      finished = true;
      wake?.();
    };

    // The slot is reserved on acquisition and released in `finally`, so a job cancelled
    // while queued or one that throws never leaks a slot.
    const result = this.slot(job.id).then(async () => {
      try {
        if (abort.signal.aborted) throw new Error("cancelled");
        record.status = "running";
        record.started_at = Date.now();
        const out = await job.body({ signal: abort.signal, emit });
        finish("done", null);
        return out;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        finish(abort.signal.aborted ? "cancelled" : "failed", msg);
        throw e;
      } finally {
        this.running--;
        this.next();
      }
    });
    result.catch(() => {});

    const events: AsyncIterable<JobEvent> = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (buffer.length) {
            yield buffer.shift() as JobEvent;
            continue;
          }
          if (finished) return;
          await new Promise<void>((r) => {
            wake = r;
          });
          wake = null;
        }
      },
    };

    return {
      id: job.id,
      place: this.place,
      runner: this.id,
      events,
      result,
      cancel: () => {
        abort.abort();
        const i = this.queue.findIndex((q) => q.id === job.id);
        if (i >= 0) {
          // Still queued: drop it without ever taking a slot. `result` stays pending until
          // the entry would have run, so resolve it now.
          const [entry] = this.queue.splice(i, 1);
          this.running++;
          entry?.resolve();
        }
      },
    };
  }

  private slot(id: string): Promise<void> {
    if (this.running < this.maxJobs && this.queue.length === 0) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push({ id, resolve });
    });
  }

  private next() {
    if (this.running >= this.maxJobs) return;
    const entry = this.queue.shift();
    if (entry) {
      this.running++;
      entry.resolve();
    }
  }
}

/**
 * The registry: every live runner, and the placement rule. The rule is deliberately small:
 * the first runner that can satisfy the job's needs and has a free slot, local runners
 * first. Liveness, heartbeats, and cost will refine it (see the issues).
 */
export class Runners {
  private runners: Runner[] = [];

  add(r: Runner) {
    this.runners.push(r);
  }

  all(): Runner[] {
    return [...this.runners];
  }

  place(needs: JobNeeds | undefined): Runner | undefined {
    const able = this.runners.filter((r) => r.can(needs));
    const ordered = [...able].sort((a, b) => placeRank(a.place) - placeRank(b.place));
    return (
      ordered.find((r) => {
        const c = r.capacity();
        return c.running < c.max_jobs;
      }) ?? ordered[0]
    );
  }

  run<R>(job: Work<R>): JobHandle<R> {
    const r = this.place(job.needs);
    if (!r) throw new Error(`no runner can take job ${job.id} (${job.kind})`);
    return r.run(job);
  }

  jobs(): JobRecord[] {
    return this.runners.flatMap((r) => r.list()).sort((a, b) => a.id.localeCompare(b.id));
  }
}

function placeRank(p: Runner["place"]): number {
  return p === "local" ? 0 : 1;
}
