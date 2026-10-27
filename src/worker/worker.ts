import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalRunner } from "../server/runner/local.ts";
import {
  type Job,
  type JobEventInput,
  JobReport,
  type JobResult,
  type WorkerClaim,
  type WorkerDetails,
} from "../shared/jobs.ts";
import { RESEARCH_FILE } from "../shared/research.ts";
import type { JobKind } from "./kinds/types.ts";

export type WorkerConfig = {
  details?: WorkerDetails;
  id: string;
  url: string;
  token: string;
  place: "local" | "sprite";
  dataDir: string;
  maxJobs: number;
  credentials: string[];
  repos: string[];
  /** Toolchains installed here; refreshed after a provision job. */
  tools: string[];
  /** Install missing toolchains before a job that needs them (needs mise). */
  autoProvision: boolean;
  waitMs: number;
  /** How often a busy worker and a running job check in, so neither looks dead. */
  heartbeatMs?: number;
  /** Retries for events and finishes when the capo is briefly unreachable. */
  retries?: number;
  retryMs?: number;
  /** The work-style rules, prepended to every agent job's instructions. */
  rules: string;
  /** The fio commit this worker runs, declared on every claim. */
  commit?: string;
};

/** What a worker needs from its checkouts; `Checkouts` is the real one, tests fake it. */
export type CheckoutsLike = {
  worktree: (repo: string, jobId: string) => Promise<string>;
  release: (repo: string, jobId: string, failed?: boolean) => Promise<void>;
  cacheEnv: (repo: string) => Record<string, string>;
  changedFiles?: (repo: string, jobId: string) => Promise<string[]>;
  /** Housekeeping: kept worktrees past their hold, caches over the cap. */
  clean?: () => Promise<unknown>;
  observations?: () => Promise<NonNullable<WorkerDetails["checkouts"]>>;
};

export type WorkerDeps = {
  kinds: JobKind[];
  fetch: typeof fetch;
  checkouts: CheckoutsLike;
  /** Re-detect installed toolchains, after a provision job. */
  installed?: () => Promise<string[]>;
  /** The repos this worker should handle now: the capo's list changes when repos are added. */
  repos?: () => Promise<string[]>;
  /** How often to refresh the repo list, in ms (default 2 minutes). */
  reposEveryMs?: number;
  log?: (line: string) => void;
  runner?: LocalRunner;
  /** Called when the capo asks for a restart; running jobs drain before the loop returns. */
  onRestart?: () => void;
  /**
   * Self-update: asked every `everyMs` while no job runs; when `ready` says yes, the loop
   * ends without claiming more work, so the caller can update and restart.
   */
  update?: { everyMs: number; ready: () => Promise<boolean> };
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
  const once = async (path: string, body: unknown, signal?: AbortSignal) => {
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
  // The capo restarts on a deploy and a Sprite can be asleep for a moment: a result must not
  // be lost to that. Events and finishes retry; a 4xx other than 408 or 429 does not.
  const api = async (path: string, body: unknown, signal?: AbortSignal) => {
    const retries = path.includes("/claim") ? 0 : (cfg.retries ?? 5);
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(path, body, signal);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const permanent = /HTTP 4(0[0-79]|[1-9][0-9])/.test(msg) && !/HTTP 4(08|29)/.test(msg);
        if (permanent || attempt >= retries || signal?.aborted) throw e;
        log(`${path}: ${msg.split("\n")[0]}; retry ${attempt + 1} of ${retries}`);
        await sleep(Math.min(30_000, (cfg.retryMs ?? 2000) * 2 ** attempt), signal);
      }
    }
  };

  let finished = 0;
  let draining = false;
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
    // A long, quiet job (a model thinking) still shows a pulse: an empty batch bumps its heartbeat.
    const pulse = setInterval(() => {
      if (!buffer.length)
        void api(`/api/jobs/${job.id}/events`, { events: [] }).catch((e) =>
          log(`heartbeat ${job.id}: ${e}`),
        );
    }, cfg.heartbeatMs ?? 30_000);
    // Every repo the job touches gets its own worktree, released when the job ends.
    const used = new Set<string>();
    const paths = new Map<string, string>();
    const handle = runner.run<JobResult>({
      id: job.id,
      kind: job.kind,
      task: job.project,
      needs: job.needs,
      body: async ({ signal, emit }) => {
        if (!kind) throw new Error(`this worker has no kind ${job.kind}`);
        const wanted = new Set<string>([
          ...(job.needs.repos ?? []),
          ...(kind.needs?.(job.input).repos ?? []),
        ]);
        for (const repo of wanted) {
          if (!cfg.repos.includes(repo))
            throw new Error(`repo ${repo} is not one this worker handles`);
          paths.set(
            repo,
            await deps.checkouts.worktree(repo, kind.worktreeKey?.(job.input) ?? job.id),
          );
          used.add(repo);
        }
        // The budget may have run out, or the job been cancelled, while the checkout was prepared.
        if (signal.aborted) throw new Error("cancelled before the job started");
        const before =
          typeof job.input.research === "string"
            ? await researchFiles(paths)
            : new Map<string, string>();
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
            if (!cfg.repos.includes(repo))
              throw new Error(`repo ${repo} is not one this worker handles`);
            used.add(repo);
            return (
              paths.get(repo) ??
              (() => {
                throw new Error(`worktree for ${repo} was not prepared`);
              })()
            );
          },
          env: Object.assign({}, ...[...paths.keys()].map((r) => deps.checkouts.cacheEnv(r))),
          capo: async (method, path, body) => {
            const res = await deps.fetch(`${cfg.url}${path}`, {
              method,
              headers: {
                "Content-Type": "application/json",
                ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              signal,
            });
            if (!res.ok)
              throw new Error(
                `${method} ${path}: HTTP ${res.status} ${await res.text().catch(() => "")}`,
              );
            return res.json();
          },
        });
        if (signal.aborted) throw new Error("cancelled");
        const r = JobReport.parse(report);
        // A research job on an agent harness leaves its write-up in the worktree.
        const { document: reportedDocument, ...summary } = r;
        const fileDocument =
          typeof job.input.research === "string" ? await researchFile(paths, before) : undefined;
        const document = fileDocument ?? (reportedDocument.trim() ? reportedDocument : undefined);
        const files = new Set<string>();
        // A kept worktree moves between items, so its diff from the start is not this job's.
        for (const repo of kind.keepWorktree ? [] : used) {
          try {
            for (const file of (await deps.checkouts.changedFiles?.(repo, job.id)) ?? [])
              if (!(document && file === RESEARCH_FILE)) files.add(file);
          } catch (e) {
            log(`changed files for ${job.id}: ${e}`);
          }
        }
        return {
          ...summary,
          ...(document ? { document } : {}),
          attention: r.attention.map((a, i) => ({
            ...a,
            id: `${job.id.slice(0, 8)}-${i + 1}`,
            answer: null,
          })),
          artifacts: { commits: [], prs: [], files: [...files] },
        };
      },
    });
    o.signal?.addEventListener("abort", handle.cancel);
    // A research budget's minutes are a hard limit: the job is stopped when they run out.
    const minutes = Number((job.input.budget as { minutes?: unknown } | undefined)?.minutes);
    let overtime = false;
    const limit =
      minutes > 0
        ? setTimeout(() => {
            overtime = true;
            handle.cancel();
          }, minutes * 60_000)
        : undefined;
    let failed = false;
    try {
      const result = await handle.result;
      clearInterval(timer);
      clearInterval(pulse);
      await flush();
      await api(`/api/jobs/${job.id}/finish`, { result });
      log(`done ${job.kind} ${job.id}`);
      if (job.kind === "provision" && deps.installed) cfg.tools = await deps.installed();
    } catch (e) {
      failed = true;
      clearInterval(timer);
      clearInterval(pulse);
      await flush();
      const error = overtime
        ? `stopped at its budget of ${minutes} minutes`
        : e instanceof Error
          ? e.message
          : String(e);
      await api(`/api/jobs/${job.id}/finish`, { error }).catch((err) =>
        log(`finish ${job.id}: ${err}`),
      );
      log(`failed ${job.kind} ${job.id}: ${error.split("\n")[0]}`);
    } finally {
      clearTimeout(limit);
      finished++;
      for (const repo of kind?.keepWorktree ? [] : used) {
        await deps.checkouts
          .release(repo, job.id, failed)
          .catch((err) => log(`release ${repo}: ${err}`));
      }
    }
  };

  log(
    `worker ${cfg.id} (${cfg.place}) on ${cfg.url}, kinds ${deps.kinds.map((k) => k.name).join(",")}, tools ${cfg.tools.join(",") || "none"}, up to ${cfg.maxJobs} jobs`,
  );
  // Housekeeping on a timer, not an agent: prune kept worktrees and trim caches once an hour.
  const chores = setInterval(
    () => void deps.checkouts.clean?.().catch((e) => log(`clean: ${e}`)),
    3600_000,
  );
  let lastUpdateCheck = Date.now();
  let reposAt = Date.now();
  while (!o.signal?.aborted) {
    if (deps.repos && Date.now() - reposAt >= (deps.reposEveryMs ?? 120_000)) {
      reposAt = Date.now();
      try {
        const next = await deps.repos();
        const added = next.filter((r) => !cfg.repos.includes(r));
        if (added.length) log(`now handling ${added.join(", ")}`);
        cfg.repos = next;
      } catch (e) {
        log(`repos: ${e instanceof Error ? e.message : e}`);
      }
    }
    const cap = runner.capacity();
    // Only between jobs: a restart kills a running job's subprocesses.
    if (
      deps.update &&
      cap.running === 0 &&
      inflight.size === 0 &&
      Date.now() - lastUpdateCheck >= deps.update.everyMs
    ) {
      lastUpdateCheck = Date.now();
      const ready = await deps.update.ready().catch((e) => {
        log(`self-update: ${e}`);
        return false;
      });
      if (ready) {
        await api(`/api/workers/${encodeURIComponent(cfg.id)}/claim`, {
          place: cfg.place,
          kinds: [...byName.keys()],
          max_jobs: cfg.maxJobs,
          running: 0,
          credentials: cfg.credentials,
          repos: cfg.repos,
          tools: cfg.tools,
          details: cfg.details,
          control_version: deps.onRestart ? 1 : undefined,
          updating: true,
          wait_ms: 0,
        }).catch((e) => log(`updating heartbeat: ${e}`));
        log("idle with an update ready; stopping to restart");
        break;
      }
    }
    if (deps.checkouts.observations) {
      try {
        cfg.details = { ...cfg.details, checkouts: await deps.checkouts.observations() };
      } catch (e) {
        log(`checkout observations: ${e}`);
      }
    }
    const claim: WorkerClaim = {
      details: cfg.details,
      control_version: deps.onRestart ? 1 : undefined,
      place: cfg.place,
      kinds: [...byName.keys()],
      credentials: cfg.credentials,
      repos: cfg.repos,
      tools: cfg.tools,
      max_jobs: cfg.maxJobs,
      running: cap.running,
      cpus: cap.cpus,
      free_mb: cap.free_mb,
      ...(cfg.commit ? { commit: cfg.commit } : {}),
      wait_ms: cap.running >= cfg.maxJobs ? 0 : cfg.waitMs,
    };
    let job: Job | null = null;
    let restart = false;
    try {
      if (cap.running >= cfg.maxJobs) {
        // Full: check in without taking work, so the capo keeps seeing this worker.
        const response = await api(
          `/api/workers/${encodeURIComponent(cfg.id)}/claim`,
          { ...claim, wait_ms: 0 },
          o.signal,
        ).catch((e) => {
          log(`heartbeat: ${e}`);
          return null;
        });
        if (response?.restart && deps.onRestart) {
          draining = true;
          deps.onRestart();
          break;
        }
        await Promise.race([...inflight, sleep(cfg.heartbeatMs ?? 30_000, o.signal)]);
        continue;
      }
      ({ job, restart = false } = await api(
        `/api/workers/${encodeURIComponent(cfg.id)}/claim`,
        claim,
        o.signal,
      ));
    } catch (e) {
      if (o.signal?.aborted) break;
      log(`claim: ${e instanceof Error ? e.message : e}; retrying in 5 s`);
      await sleep(5000, o.signal);
      continue;
    }
    if (restart && deps.onRestart) {
      draining = true;
      deps.onRestart();
      break;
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
  const drainPulse = draining
    ? setInterval(() => {
        void api(`/api/workers/${encodeURIComponent(cfg.id)}/claim`, {
          place: cfg.place,
          kinds: [...byName.keys()],
          credentials: cfg.credentials,
          repos: cfg.repos,
          tools: cfg.tools,
          details: cfg.details,
          control_version: 1,
          updating: true,
          max_jobs: cfg.maxJobs,
          running: runner.capacity().running,
          wait_ms: 0,
        }).catch((e) => log(`draining heartbeat: ${e}`));
      }, cfg.heartbeatMs ?? 30_000)
    : null;
  await Promise.all(inflight);
  if (drainPulse) clearInterval(drainPulse);
  clearInterval(chores);
  return finished;
}

/** Each worktree's RESEARCH.md as it stands now, for telling this job's output from older text. */
async function researchFiles(paths: Map<string, string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const dir of paths.values())
    out.set(dir, await readFile(join(dir, RESEARCH_FILE), "utf8").catch(() => ""));
  return out;
}

/** The first non-empty write-up among a job's worktrees that this job wrote or changed. */
async function researchFile(
  paths: Map<string, string>,
  before: Map<string, string>,
): Promise<string | undefined> {
  for (const dir of paths.values()) {
    const text = await readFile(join(dir, RESEARCH_FILE), "utf8").catch(() => "");
    if (text.trim() && text !== before.get(dir)) return text;
  }
  return undefined;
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
