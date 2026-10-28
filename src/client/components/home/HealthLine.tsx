import type { Status } from "../../../shared/schema.ts";
import type { ActionView, JobsView, WatchView } from "../../lib/api.ts";
import { formatTokens, relativeTime } from "../Panels.tsx";
import { failedJobs, failedWrites } from "./failures.ts";
import type { Kind } from "./filters.tsx";
import { jobLabel } from "./steps.ts";

/**
 * `bb health` in one line: model, last tick, workers, queue, failures today. The queue and
 * failure counts open their filters, and what is running is named under the line.
 */
export function HealthLine({
  status,
  jobs,
  watch,
  actions,
  onFilter,
  onWorkers,
  workersOpen,
}: {
  status: Status | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  onFilter: (kind: Kind) => void;
  onWorkers: () => void;
  workersOpen: boolean;
}) {
  if (!status || !jobs) return <p className="text-xs text-muted">Loading</p>;
  const live = jobs.workers.filter((w) => jobs.live.includes(w.id));
  const queued = jobs.jobs.filter((j) => j.status === "queued").length;
  const running = jobs.jobs.filter((j) => j.status === "running");
  // The same count as the failure cards: failed jobs and writes, repeats folded.
  const failed = failedJobs(jobs).length + failedWrites(actions).length;
  const tick = watch?.last ? relativeTime(watch.last.at) : "no tick yet";
  const parts: { text: string; ok: boolean; kind?: Kind }[] = [
    ...(status.pause?.paused ? [{ text: "paused", ok: false }] : []),
    { text: status.capo.model, ok: true },
    {
      text: `tick ${tick}`,
      ok: Boolean(watch?.last) && Date.now() - (watch?.last?.at ?? 0) < 25 * 60_000,
    },
    {
      text: `${live.length} worker${live.length === 1 ? "" : "s"}`,
      ok: live.length > 0 || queued === 0,
    },
    { text: `${running.length} running, ${queued} queued`, ok: true, kind: "flight" },
    { text: `${failed} failed today`, ok: failed === 0, kind: "failures" },
    {
      text: `context ${formatTokens(status.context_tokens)} of ${formatTokens(status.context_budget)}`,
      ok: true,
    },
  ];
  const retired = watch?.sweep?.retired.length ?? 0;
  if (retired) parts.push({ text: `${retired} retired`, ok: true });
  return (
    <div className="flex flex-col gap-1">
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        {parts.map((p, index) =>
          index === 2 ? (
            <button
              key="workers"
              type="button"
              onClick={(event) => {
                event.currentTarget.focus();
                onWorkers();
              }}
              aria-expanded={workersOpen}
              className={`${p.ok ? "text-muted" : "text-wait"} underline decoration-dotted underline-offset-2`}
            >
              {p.text}
            </button>
          ) : p.kind ? (
            <button
              key={p.text}
              type="button"
              onClick={() => onFilter(p.kind as Kind)}
              className={`hover:underline ${p.ok ? "text-muted" : "text-wait"}`}
            >
              {p.text}
            </button>
          ) : (
            <span key={p.text} className={p.ok ? "text-muted" : "text-wait"}>
              {p.text}
            </span>
          ),
        )}
      </p>
      {running.length > 0 && (
        <p className="line-clamp-2 text-xs text-muted">
          <span className="mr-1.5 inline-block h-2 w-2 animate-pulse rounded-full bg-wait" />
          {running.map((j) => `${j.project.split("/")[1] ?? j.project} ${jobLabel(j)}`).join(", ")}
        </p>
      )}
    </div>
  );
}
