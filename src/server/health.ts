import type { ActionStore } from "./actions.ts";
import type { JobStore } from "./jobs.ts";
import type { Watch } from "./watch.ts";

/**
 * The capo-side checks `bb health` runs, as data: the capo, the watch loop, workers, the
 * queue, recent failures, and what waits on the person. The machine checks (the local worker
 * process, the work dir) stay in `bb health`, which runs where they are.
 */

export type HealthLevel = "ok" | "warn" | "fail";
export type HealthCheck = { level: HealthLevel; check: string; message: string };

export type HealthDeps = {
  capo: { provider: string; model: string };
  messages: number;
  watch: Pick<Watch, "last" | "proposals">;
  jobs: Pick<JobStore, "list" | "liveWorkers">;
  actions: Pick<ActionStore, "list">;
  /** A last tick older than this many minutes warns. */
  tickLimitMin: number;
  /** A queued job older than this many minutes warns. */
  queueLimitMin: number;
};

const HOUR = 3600_000;

/** Minutes since a millisecond timestamp, as a short phrase. */
export function ago(ms: number, now = Date.now()): string {
  const m = Math.floor((now - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 120) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

export function healthChecks(d: HealthDeps, now = Date.now()): HealthCheck[] {
  const checks: HealthCheck[] = [
    {
      level: "ok",
      check: "capo",
      message: `${d.capo.provider}/${d.capo.model}, ${d.messages} messages`,
    },
  ];

  const last = d.watch.last;
  if (!last)
    checks.push({
      level: "warn",
      check: "watch",
      message: "no tick since the capo started (loop off, or just restarted)",
    });
  else if (last.error)
    checks.push({
      level: "warn",
      check: "watch",
      message: `last tick ${ago(last.at, now)} reported: ${last.error}`,
    });
  else if (now - last.at > d.tickLimitMin * 60_000)
    checks.push({
      level: "warn",
      check: "watch",
      message: `last tick ${ago(last.at, now)} (over ${d.tickLimitMin} min)`,
    });
  else
    checks.push({
      level: "ok",
      check: "watch",
      message: `last tick ${ago(last.at, now)}, ${last.candidates.length} candidates`,
    });

  const live = d.jobs.liveWorkers(now);
  const queued = d.jobs.list({ status: "queued", limit: 200 });
  const running = d.jobs.list({ status: "running", limit: 200 });
  if (live.length)
    checks.push({
      level: "ok",
      check: "workers",
      message: `${live.length} live (${live.map((w) => `${w.id} ${w.running}/${w.max_jobs}`).join(", ")})`,
    });
  else if (queued.length)
    checks.push({
      level: "fail",
      check: "workers",
      message: `no live worker and ${queued.length} job(s) queued`,
    });
  else checks.push({ level: "warn", check: "workers", message: "no live worker (nothing queued)" });

  const oldest = queued.length ? Math.min(...queued.map((j) => j.created_at)) : undefined;
  checks.push(
    oldest !== undefined && now - oldest > d.queueLimitMin * 60_000
      ? {
          level: "warn",
          check: "queue",
          message: `${queued.length} queued, oldest ${ago(oldest, now)}; ${running.length} running`,
        }
      : {
          level: "ok",
          check: "queue",
          message: `${queued.length} queued, ${running.length} running`,
        },
  );

  const failed = d.jobs
    .list({ status: "failed", limit: 50 })
    .filter((j) => (j.finished_at ?? 0) > now - HOUR);
  checks.push(
    failed.length
      ? {
          level: "warn",
          check: "failures",
          message: `${failed.length} failed in the last hour: ${failed
            .slice(0, 3)
            .map((j) => `${j.id.slice(0, 8)} ${j.kind} ${(j.error ?? "").split("\n")[0]}`)
            .join("; ")}`,
        }
      : { level: "ok", check: "failures", message: "none in the last hour" },
  );

  const open = d.watch.proposals();
  const cards = d.actions.list("proposed", 200);
  const waiting = [...open.map((w) => w.created_at), ...cards.map((a) => a.created_at)];
  checks.push({
    level: "ok",
    check: "proposals",
    message: waiting.length
      ? `${open.length} watch proposal(s) and ${cards.length} write card(s) waiting for you, oldest ${ago(Math.min(...waiting), now)}`
      : "none waiting",
  });
  return checks;
}
