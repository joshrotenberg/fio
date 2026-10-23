import { existsSync } from "node:fs";
import { join } from "node:path";
import { LocalRunner } from "../server/runner/local.ts";
import {
  type Job,
  type JobEventInput,
  JobReport,
  type JobResult,
  type WorkerClaim,
} from "../shared/jobs.ts";
import type { JobKind } from "./kinds/types.ts";

export type WorkerConfig = {
  id: string;
  url: string;
  token: string;
  place: "local" | "sprite";
  reposDir: string;
  dataDir: string;
  maxJobs: number;
  credentials: string[];
  repos: string[];
  waitMs: number;
  /** The work-style rules, prepended to every agent job's instructions. */
  rules: string;
};

export type WorkerDeps = {
  kinds: JobKind[];
  fetch: typeof fetch;
  log?: (line: string) => void;
  runner?: LocalRunner;
};

/**
 * The worker loop: claim a job the capo has for us, run its kind through the runner while
 * streaming events back, finish with the report or the error, repeat. `stopWhenIdle` ends
 * the loop on the first empty claim, for tests and one-shot runs.
 */
export async function runWorker(
  cfg: WorkerConfig,
  deps: WorkerDeps,
  o: { signal?: AbortSignal; stopWhenIdle?: boolean } = {},
): Promise<number> {
  const log = deps.log ?? (() => {});
  const byName = new Map(deps.kinds.map((k) => [k.name, k]));
  const runner =
    deps.runner ??
    new LocalRunner({
      id: cfg.id,
      maxJobs: cfg.maxJobs,
      credentials: cfg.credentials,
      repos: cfg.repos,
    });
  const api = async (path: string, body: unknown, signal?: AbortSignal) => {
    const res = await deps.fetch(`${cfg.url}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text().catch(() => "")}`);
    return res.json();
  };

  let finished = 0;
  const inflight = new Set<Promise<void>>();

  const execute = async (job: Job) => {
    const kind = byName.get(job.kind);
    const buffer: JobEventInput[] = [];
    let flushing: Promise<void> | null = null;
    const flush = async () => {
      if (!buffer.length || flushing) return;
      const batch = buffer.splice(0);
      flushing = api(`/api/jobs/${job.id}/events`, { events: batch })
        .catch((e) => log(`events for ${job.id}: ${e}`))
        .finally(() => {
          flushing = null;
        });
      await flushing;
    };
    const timer = setInterval(() => void flush(), 500);
    const handle = runner.run<JobResult>({
      id: job.id,
      kind: job.kind,
      task: job.project,
      needs: job.needs,
      body: async ({ signal, emit }) => {
        if (!kind) throw new Error(`this worker has no kind ${job.kind}`);
        const report = await kind.run(job.input, {
          job,
          signal,
          dataDir: cfg.dataDir,
          rules: cfg.rules,
          emit: (e) => {
            buffer.push(e);
            emit({ type: "progress", text: e.text });
          },
          repoPath: (repo) => {
            const p = join(cfg.reposDir, ...repo.split("/"));
            if (!existsSync(p)) throw new Error(`repo ${repo} is not checked out at ${p}`);
            return p;
          },
        });
        const r = JobReport.parse(report);
        return {
          ...r,
          attention: r.attention.map((a, i) => ({
            ...a,
            id: `${job.id.slice(0, 8)}-${i + 1}`,
            answer: null,
          })),
          artifacts: { commits: [], prs: [], files: [] },
        };
      },
    });
    o.signal?.addEventListener("abort", handle.cancel);
    try {
      const result = await handle.result;
      clearInterval(timer);
      await flush();
      await api(`/api/jobs/${job.id}/finish`, { result });
      log(`done ${job.kind} ${job.id}`);
    } catch (e) {
      clearInterval(timer);
      await flush();
      const error = e instanceof Error ? e.message : String(e);
      await api(`/api/jobs/${job.id}/finish`, { error }).catch((err) =>
        log(`finish ${job.id}: ${err}`),
      );
      log(`failed ${job.kind} ${job.id}: ${error.split("\n")[0]}`);
    } finally {
      finished++;
    }
  };

  log(
    `worker ${cfg.id} (${cfg.place}) on ${cfg.url}, kinds ${deps.kinds.map((k) => k.name).join(",")}, up to ${cfg.maxJobs} jobs`,
  );
  while (!o.signal?.aborted) {
    const cap = runner.capacity();
    const claim: WorkerClaim = {
      place: cfg.place,
      kinds: [...byName.keys()],
      credentials: cfg.credentials,
      repos: cfg.repos,
      max_jobs: cfg.maxJobs,
      running: cap.running,
      cpus: cap.cpus,
      free_mb: cap.free_mb,
      wait_ms: cap.running >= cfg.maxJobs ? 0 : cfg.waitMs,
    };
    let job: Job | null = null;
    try {
      if (cap.running >= cfg.maxJobs) {
        await Promise.race(inflight);
        continue;
      }
      ({ job } = await api(`/api/workers/${cfg.id}/claim`, claim, o.signal));
    } catch (e) {
      if (o.signal?.aborted) break;
      log(`claim: ${e instanceof Error ? e.message : e}; retrying in 5 s`);
      await sleep(5000, o.signal);
      continue;
    }
    if (!job) {
      if (o.stopWhenIdle) {
        await Promise.all(inflight);
        break;
      }
      continue;
    }
    log(`claimed ${job.kind} ${job.id} for ${job.project}`);
    const p = execute(job).finally(() => inflight.delete(p));
    inflight.add(p);
  }
  await Promise.all(inflight);
  return finished;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });
}
