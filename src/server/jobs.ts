import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import {
  canRun,
  type FinishInput,
  type Job,
  type JobEvent,
  type JobEventInput,
  type JobInput,
  JobResult,
  type JobStatus,
  type Profile,
  type WorkerClaim,
  type WorkerInfo,
  type WorkerView,
} from "../shared/jobs.ts";
import { tagsFor } from "./tags.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  input TEXT NOT NULL,
  needs TEXT NOT NULL,
  harness TEXT,
  status TEXT NOT NULL,
  place TEXT,
  worker TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  heartbeat_at INTEGER,
  finished_at INTEGER,
  result TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, created_at);
CREATE INDEX IF NOT EXISTS jobs_worker ON jobs (worker, finished_at);
CREATE TABLE IF NOT EXISTS job_events (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS job_events_job ON job_events (job_id, id);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  info TEXT NOT NULL,
  last_seen INTEGER NOT NULL
);
`;

type JobRow = {
  id: string;
  project: string;
  kind: string;
  input: string;
  needs: string;
  harness: string | null;
  status: JobStatus;
  place: Job["place"];
  worker: string | null;
  created_at: number;
  claimed_at: number | null;
  heartbeat_at: number | null;
  finished_at: number | null;
  result: string | null;
  error: string | null;
};

type EventRow = {
  id: number;
  job_id: string;
  type: JobEvent["type"];
  text: string;
  data: string;
  created_at: number;
};

/** The job queue, on the capo's database. One writer, so claims are plain updates. */
export class JobStore {
  private db: DatabaseSync;
  /** Fires "job" when something is enqueued, so a waiting claim can retry. */
  readonly events = new EventEmitter();
  /** A worker heard from within this window counts as live. */
  freshMs = 90_000;
  /** How long a job waits for a local worker before a Sprite may take it. */
  patienceMs = 120_000;

  /** While true, no job is claimed: the global pause. Running jobs finish. */
  private paused: () => boolean = () => false;

  constructor(
    db: DatabaseSync,
    o: { freshMs?: number; patienceMs?: number; paused?: () => boolean } = {},
  ) {
    this.db = db;
    if (o.paused) this.paused = o.paused;
    if (o.freshMs) this.freshMs = o.freshMs;
    if (o.patienceMs !== undefined) this.patienceMs = o.patienceMs;
    this.db.exec(SCHEMA);
    this.events.setMaxListeners(100);
    // Databases from before the harness column.
    const cols = this.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "harness"))
      this.db.exec("ALTER TABLE jobs ADD COLUMN harness TEXT");
    const workerCols = this.db.prepare("PRAGMA table_info(workers)").all() as { name: string }[];
    if (!workerCols.some((c) => c.name === "restart_requested_at"))
      this.db.exec("ALTER TABLE workers ADD COLUMN restart_requested_at INTEGER");
  }

  enqueue(input: JobInput, now = Date.now()): Job {
    const id = randomUUID();
    const harness =
      input.harness ?? (input.kind === "claude-code" || input.kind === "codex" ? input.kind : null);
    this.db
      .prepare(
        `INSERT INTO jobs (id, project, kind, input, needs, harness, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        id,
        input.project,
        input.kind,
        JSON.stringify(input.input),
        JSON.stringify(input.needs),
        harness,
        now,
      );
    const job = this.get(id);
    if (!job) throw new Error("insert failed");
    this.events.emit("job", job);
    return job;
  }

  /**
   * Something that already happened on a worker, recorded as a finished job so the Jobs
   * panel shows it beside the rest: a worker restart after a self-update.
   */
  record(
    input: JobInput,
    worker: { id: string; place: Job["place"] },
    outcome: FinishInput,
    now = Date.now(),
  ): Job {
    const id = randomUUID();
    const ok = "result" in outcome;
    this.db
      .prepare(
        `INSERT INTO jobs (id, project, kind, input, needs, harness, status, place, worker,
           created_at, claimed_at, finished_at, result, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.project,
        input.kind,
        JSON.stringify(input.input),
        JSON.stringify(input.needs),
        input.harness ?? null,
        ok ? "done" : "failed",
        worker.place,
        worker.id,
        now,
        now,
        now,
        ok ? JSON.stringify(JobResult.parse(outcome.result)) : null,
        ok ? null : outcome.error,
      );
    const job = this.get(id) as Job;
    this.events.emit("finished", job);
    return job;
  }

  get(id: string): Job | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? fromRow(row, this.db) : undefined;
  }

  /** A job by id or a unique prefix of it; throws when the prefix is ambiguous. */
  find(idOrPrefix: string): Job | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE id LIKE ? ORDER BY created_at DESC LIMIT 3")
      .all(`${idOrPrefix}%`) as JobRow[];
    if (rows.length > 1)
      throw new Error(
        `${idOrPrefix} matches ${rows.length} jobs: ${rows.map((r) => r.id).join(", ")}`,
      );
    return rows[0] ? fromRow(rows[0], this.db) : undefined;
  }

  list(o: { status?: JobStatus; project?: string; limit?: number } = {}): Job[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.status) {
      where.push("status = ?");
      args.push(o.status);
    }
    if (o.project) {
      where.push("project = ?");
      args.push(o.project);
    }
    const sql = `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC
      LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.limit ?? 50) as JobRow[]).map((r) =>
      fromRow(r, this.db),
    );
  }

  /** Every finished job with an attention item still waiting on an answer, however old. */
  openAttention(): Job[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs WHERE result LIKE '%"answer":null%' ORDER BY COALESCE(finished_at, created_at) DESC`,
      )
      .all() as JobRow[];
    return rows
      .map((r) => fromRow(r, this.db))
      .filter((j) => j.result?.attention.some((a) => a.answer === null));
  }

  /**
   * The oldest queued job this worker can run, claimed for it. Placement is local first: a
   * Sprite worker leaves a job that a fresh local worker with a free slot could run, until the
   * job has waited past the patience window.
   */
  claim(workerId: string, w: WorkerClaim, now = Date.now()): Job | undefined {
    this.touchWorker(workerId, w, now);
    if (
      this.paused() ||
      w.updating ||
      this.restartRequested(workerId) !== null ||
      w.running >= w.max_jobs
    )
      return undefined;
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 200")
      .all() as JobRow[];
    const locals =
      w.place === "sprite"
        ? this.liveWorkers(now).filter(
            (x) =>
              x.place === "local" &&
              x.id !== workerId &&
              !x.updating &&
              this.restartRequested(x.id) === null,
          )
        : [];
    for (const row of rows) {
      if (!w.kinds.includes(row.kind)) continue;
      // One session per repo: a lane job waits while another lane job for its repo runs.
      if (row.kind === "lane" && this.laneRunning(row.project)) continue;
      const job = fromRow(row, this.db);
      if (!canRun(w, job.needs)) continue;
      if (
        w.place === "sprite" &&
        now - job.created_at < this.patienceMs &&
        locals.some(
          (x) => x.running < x.max_jobs && x.kinds.includes(job.kind) && canRun(x, job.needs),
        )
      ) {
        continue;
      }
      const res = this.db
        .prepare(
          `UPDATE jobs SET status = 'running', place = ?, worker = ?, claimed_at = ?, heartbeat_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(w.place, workerId, now, now, job.id);
      if (res.changes === 1) return this.get(job.id);
    }
    return undefined;
  }

  private laneRunning(project: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM jobs WHERE kind = 'lane' AND project = ? AND status = 'running'")
        .get(project),
    );
  }

  /** The repo's lane job still waiting to be claimed, the lane's mailbox, if any. */
  queuedLane(project: string): Job | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM jobs WHERE kind = 'lane' AND project = ? AND status = 'queued' ORDER BY created_at LIMIT 1",
      )
      .get(project) as JobRow | undefined;
    return row ? fromRow(row, this.db) : undefined;
  }

  /** Whether a job of this kind was queued for this item and head (`input.number`, `input.sha`). */
  tried(kind: string, project: string, number: number, sha: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM jobs WHERE kind = ? AND project = ? AND json_extract(input, '$.number') = ? AND json_extract(input, '$.sha') = ? LIMIT 1",
        )
        .get(kind, project, number, sha),
    );
  }

  /**
   * Add an item to a queued lane job. Returns the job, or undefined when it was claimed in the
   * meantime (the caller then starts a new one).
   */
  appendLaneItem(id: string, item: Record<string, unknown>): Job | undefined {
    const job = this.get(id);
    if (!job || job.status !== "queued" || job.kind !== "lane") return undefined;
    const items = [...((job.input.items as unknown[]) ?? []), item];
    const res = this.db
      .prepare("UPDATE jobs SET input = ? WHERE id = ? AND status = 'queued'")
      .run(JSON.stringify({ ...job.input, items }), id);
    if (res.changes !== 1) return undefined;
    this.events.emit("job", this.get(id));
    return this.get(id);
  }

  addEvents(jobId: string, events: JobEventInput[], now = Date.now()): number {
    const job = this.get(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    const insert = this.db.prepare(
      "INSERT INTO job_events (job_id, type, text, data, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    for (const e of events) insert.run(jobId, e.type, e.text, JSON.stringify(e.data), now);
    this.db.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").run(now, jobId);
    return events.length;
  }

  eventsOf(jobId: string, after = 0, limit = 500): JobEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM job_events WHERE job_id = ? AND id > ? ORDER BY id LIMIT ?")
      .all(jobId, after, limit) as EventRow[];
    return rows.map((r) => ({
      id: r.id,
      job_id: r.job_id,
      type: r.type,
      text: r.text,
      data: JSON.parse(r.data),
      created_at: r.created_at,
    }));
  }

  finish(jobId: string, outcome: FinishInput, now = Date.now()): Job {
    const job = this.get(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    if (job.status !== "running") throw new Error(`job ${jobId} is ${job.status}`);
    if ("result" in outcome) {
      const result = JobResult.parse(outcome.result);
      this.db
        .prepare("UPDATE jobs SET status = 'done', result = ?, finished_at = ? WHERE id = ?")
        .run(JSON.stringify(result), now, jobId);
    } else {
      this.db
        .prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
        .run(outcome.error, now, jobId);
    }
    const done = this.get(jobId) as Job;
    this.events.emit("finished", done);
    return done;
  }

  cancel(jobId: string, now = Date.now()): Job | undefined {
    const job = this.get(jobId);
    if (!job || job.status === "done" || job.status === "failed") return job;
    this.db
      .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?")
      .run(now, jobId);
    const cancelled = this.get(jobId);
    this.events.emit("cancelled", cancelled);
    return cancelled;
  }

  /**
   * Queue a failed or cancelled job again as a new job with the same project, input, and needs.
   * An agent job may move to another harness, and the profile may be overridden.
   */
  retry(
    jobId: string,
    o: { harness?: "claude-code" | "codex"; profile?: Partial<Profile> } = {},
    now = Date.now(),
  ): Job {
    const job = this.get(jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    if (job.status !== "failed" && job.status !== "cancelled")
      throw new Error(`job ${jobId} is ${job.status}; only failed or cancelled jobs are retried`);
    const agent = job.kind === "claude-code" || job.kind === "codex";
    if (o.harness && !agent) throw new Error(`a ${job.kind} job has no harness to change`);
    const kind = o.harness ?? job.kind;
    const input = o.profile
      ? {
          ...job.input,
          profile: { ...((job.input.profile as object | undefined) ?? {}), ...o.profile },
        }
      : job.input;
    return this.enqueue(
      { project: job.project, kind, input, needs: job.needs, harness: agent ? kind : job.harness },
      now,
    );
  }

  /** Record an answer to an attention item on a finished job. */
  answer(jobId: string, itemId: string, answer: string): Job | undefined {
    const job = this.get(jobId);
    if (!job?.result) return job;
    const result = {
      ...job.result,
      attention: job.result.attention.map((a) => (a.id === itemId ? { ...a, answer } : a)),
    };
    this.db.prepare("UPDATE jobs SET result = ? WHERE id = ?").run(JSON.stringify(result), jobId);
    return this.get(jobId);
  }

  /** Running jobs whose worker has not been heard from for `staleMs` go back to the queue. */
  requeueStale(staleMs: number, now = Date.now()): number {
    const res = this.db
      .prepare(
        `UPDATE jobs SET status = 'queued', place = NULL, worker = NULL, claimed_at = NULL, heartbeat_at = NULL
         WHERE status = 'running' AND heartbeat_at < ?`,
      )
      .run(now - staleMs);
    if (res.changes) this.events.emit("job", null);
    return Number(res.changes);
  }

  /** Record a worker's declaration without claiming, for a heartbeat or a test. */
  touch(id: string, w: WorkerClaim, now = Date.now()) {
    this.touchWorker(id, w, now);
  }

  private touchWorker(id: string, w: WorkerClaim, now: number) {
    const { wait_ms: _wait, ...info } = w;
    if (w.details?.started_at != null) {
      this.db
        .prepare(
          "UPDATE workers SET restart_requested_at = NULL WHERE id = ? AND json_extract(info, '$.details.started_at') IS NOT ?",
        )
        .run(id, w.details.started_at);
    }
    this.db
      .prepare(
        `INSERT INTO workers (id, info, last_seen) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET info = excluded.info, last_seen = excluded.last_seen`,
      )
      .run(id, JSON.stringify(info), now);
  }

  restartRequested(id: string): number | null {
    const row = this.db.prepare("SELECT restart_requested_at FROM workers WHERE id = ?").get(id) as
      | { restart_requested_at: number | null }
      | undefined;
    return row?.restart_requested_at ?? null;
  }

  requestRestart(id: string, now = Date.now()): void {
    const worker = this.workers().find((w) => w.id === id);
    if (!worker) throw new Error("worker not found");
    if (now - worker.last_seen >= this.freshMs) throw new Error("worker is offline");
    if (worker.control_version !== 1 || worker.details?.started_at == null)
      throw new Error("worker needs an upgrade to accept restarts");
    this.db
      .prepare(
        "UPDATE workers SET restart_requested_at = COALESCE(restart_requested_at, ?) WHERE id = ?",
      )
      .run(now, id);
    this.events.emit("job", null);
  }

  /** One view for the API and capo. History is per worker, independent of the Jobs page limit. */
  workerViews(now = Date.now()): WorkerView[] {
    return this.workers().map((w) => {
      const select = (where: string, limit: number) =>
        (
          this.db
            .prepare(
              `SELECT * FROM jobs WHERE worker = ? AND ${where} ORDER BY COALESCE(finished_at, claimed_at, created_at) DESC LIMIT ?`,
            )
            .all(w.id, limit) as JobRow[]
        ).map((r) => fromRow(r, this.db));
      const current_jobs = select("status = 'running'", 200).map((job) => {
        const row = this.db
          .prepare(
            "SELECT * FROM job_events WHERE job_id = ? AND type IN ('progress', 'status') AND text != '' ORDER BY id DESC LIMIT 1",
          )
          .get(job.id) as EventRow | undefined;
        return {
          ...job,
          elapsed_ms: Math.max(0, now - (job.claimed_at ?? now)),
          last_progress: row ? { ...row, data: JSON.parse(row.data) } : null,
        };
      });
      const since = now - 24 * 3600_000;
      const counts = this.db
        .prepare(
          "SELECT status, COUNT(*) AS n FROM jobs WHERE worker = ? AND finished_at >= ? GROUP BY status",
        )
        .all(w.id, since) as { status: string; n: number }[];
      const restart_requested_at = this.restartRequested(w.id);
      const live = now - w.last_seen < this.freshMs;
      return {
        ...w,
        state: !live
          ? "offline"
          : w.updating || restart_requested_at !== null
            ? "updating"
            : current_jobs.length || w.running
              ? "busy"
              : "idle",
        uptime_ms:
          live && w.details?.started_at != null ? Math.max(0, now - w.details.started_at) : null,
        current_jobs,
        history: select("status IN ('done', 'failed', 'cancelled')", 10),
        recent: {
          since,
          done: counts.find((x) => x.status === "done")?.n ?? 0,
          failed: counts.find((x) => x.status === "failed")?.n ?? 0,
        },
        last_failure: select("status = 'failed'", 1)[0] ?? null,
        restarts: select("kind = 'restart'", 5),
        restart_requested_at,
      };
    });
  }

  /** Jobs per harness created in [since, until), for round robin and the panel. */
  harnessUsage(since: number, until = Number.MAX_SAFE_INTEGER): Record<string, number> {
    const rows = this.db
      .prepare(
        "SELECT harness, COUNT(*) AS n FROM jobs WHERE harness IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY harness",
      )
      .all(since, until) as { harness: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.harness, r.n]));
  }

  /** Tokens workers reported in [since, until), by provider and model, with the jobs that used them. */
  tokenUsage(
    since: number,
    until = Number.MAX_SAFE_INTEGER,
  ): {
    provider: string;
    model: string;
    jobs: number;
    input_tokens: number;
    output_tokens: number;
  }[] {
    return this.db
      .prepare(
        `SELECT COALESCE(json_extract(data, '$.provider'), '') AS provider,
           COALESCE(json_extract(data, '$.model'), '') AS model,
           COUNT(DISTINCT job_id) AS jobs,
           COALESCE(SUM(json_extract(data, '$.input_tokens')), 0) AS input_tokens,
           COALESCE(SUM(json_extract(data, '$.output_tokens')), 0) AS output_tokens
         FROM job_events WHERE type = 'usage' AND created_at >= ? AND created_at < ?
         GROUP BY 1, 2 ORDER BY 1, 2`,
      )
      .all(since, until) as {
      provider: string;
      model: string;
      jobs: number;
      input_tokens: number;
      output_tokens: number;
    }[];
  }

  /** Harnesses some worker seen in the last `freshMs` can run. */
  availableHarnesses(freshMs = 120_000, now = Date.now()): string[] {
    const creds = new Set(
      this.workers()
        .filter((w) => now - w.last_seen < freshMs)
        .flatMap((w) => w.credentials),
    );
    const out: string[] = [];
    if (creds.has("claude")) out.push("claude-code");
    if (creds.has("codex")) out.push("codex");
    return out;
  }

  liveWorkers(now = Date.now()): WorkerInfo[] {
    return this.workers().filter((x) => now - x.last_seen < this.freshMs);
  }

  workers(): WorkerInfo[] {
    const rows = this.db.prepare("SELECT * FROM workers ORDER BY id").all() as {
      id: string;
      info: string;
      last_seen: number;
    }[];
    return rows.map((r) => ({ id: r.id, last_seen: r.last_seen, ...JSON.parse(r.info) }));
  }
}

function fromRow(r: JobRow, db: DatabaseSync): Job {
  return {
    tags: tagsFor(db, `job:${r.id}`),
    id: r.id,
    project: r.project,
    kind: r.kind,
    input: JSON.parse(r.input),
    needs: JSON.parse(r.needs),
    harness: r.harness,
    status: r.status,
    place: r.place,
    worker: r.worker,
    created_at: r.created_at,
    claimed_at: r.claimed_at,
    finished_at: r.finished_at,
    result: r.result ? JobResult.parse(JSON.parse(r.result)) : null,
    error: r.error,
  };
}
