import { useEffect, useRef, useState } from "react";
import type { Job, WorkersView, WorkerView } from "../../shared/jobs.ts";
import { AuthError, api } from "../lib/api.ts";
import { JobRow } from "./JobsPanel.tsx";
import { relativeTime } from "./Panels.tsx";
import { TagChips } from "./Tags.tsx";

/** An inline section on wide screens and a bottom sheet on phones. */
export function WorkersPanel({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<WorkersView | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Job | null>(null);
  const [mobile, setMobile] = useState(() => !window.matchMedia("(min-width: 768px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const update = () => setMobile(!media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!mobile) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
    };
  }, [mobile]);
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let stopped = false;
    const previous = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const load = async () => {
      try {
        const next = await api.workers();
        if (!stopped) {
          setView(next);
          setError("");
        }
      } catch (e) {
        if (e instanceof AuthError) throw e;
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab" || window.matchMedia("(min-width: 768px)").matches) return;
      const elements = panel.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled), a[href]",
      );
      const first = elements?.[0];
      const last = elements?.[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("keydown", key);
      previous?.focus();
    };
  }, [onClose]);
  const accessibility = mobile
    ? ({ role: "dialog", "aria-modal": true } as const)
    : ({ role: "region" } as const);
  return (
    <>
      <button
        type="button"
        aria-label="Close workers backdrop"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 z-30 bg-black/40 md:hidden"
      />
      <section
        ref={panel}
        {...accessibility}
        aria-label="Workers"
        className="fixed inset-x-0 bottom-0 z-40 max-h-[85dvh] overflow-y-auto rounded-t-2xl border border-line bg-paper p-4 pb-[calc(env(safe-area-inset-bottom)+16px)] md:static md:z-auto md:max-h-none md:rounded-xl md:pb-4"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">Workers</h2>
          <button
            ref={close}
            type="button"
            onClick={onClose}
            className="rounded border border-line px-2 py-1 text-xs"
          >
            Close workers
          </button>
        </div>
        {error && (
          <p role="alert" className="mb-2 text-sm text-bad">
            Refresh failed: {error}. Showing the last snapshot when available.
          </p>
        )}
        {!view && !error && <p className="text-sm text-muted">Loading workers</p>}
        {view?.workers.length === 0 && (
          <p className="text-sm text-muted">No workers have checked in yet</p>
        )}
        <div className="flex flex-col gap-3">
          {view?.workers.map((worker) => (
            <WorkerCard key={worker.id} worker={worker} onJob={setSelected} />
          ))}
        </div>
        {selected && (
          <div id={`worker-job-${selected.id}`} className="mt-3 rounded-lg border border-line p-3">
            <h3 className="mb-2 break-all text-xs font-semibold">Job {selected.id}</h3>
            <JobRow key={selected.id} job={selected} initiallyOpen />
          </div>
        )}
      </section>
    </>
  );
}

export function WorkerCard({
  worker: w,
  onJob,
}: {
  worker: WorkerView;
  onJob: (job: Job) => void;
}) {
  const [pending, setPending] = useState(false);
  const [requestedStart, setRequestedStart] = useState<number | null>(null);
  const [error, setError] = useState("");
  const d = w.details;
  const requested = requestedStart !== null && requestedStart === (d?.started_at ?? 0);
  const restart = async () => {
    setPending(true);
    setError("");
    try {
      await api.restartWorker(w.id);
      setRequestedStart(d?.started_at ?? 0);
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  const jobLink = (job: Job) => (
    <>
      <a
        href={`#worker-job-${job.id}`}
        onClick={() => onJob(job)}
        className="text-brand hover:underline"
      >
        {job.kind} · {job.project}
        {job.input.number ? `#${job.input.number}` : ""} · {job.harness ?? "no harness"} ·{" "}
        {job.id.slice(0, 8)}
      </a>
      <TagChips tags={job.tags} />
    </>
  );
  return (
    <article className="space-y-2 rounded-xl border border-line bg-card p-3 text-xs [overflow-wrap:anywhere]">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">{d?.name ?? w.id}</h3>
        <span className={w.state === "offline" ? "text-muted" : "text-brand"}>{w.state}</span>
      </div>
      <p className="text-muted">
        {w.id} · {w.place} · {d?.platform ?? "platform unknown"}
      </p>
      <p>fio commit: {d?.commit?.slice(0, 12) ?? "unknown"}</p>
      <p>
        Last seen {relativeTime(w.last_seen)} · Uptime{" "}
        {w.uptime_ms == null ? "unknown" : duration(w.uptime_ms)} · Slots {w.running}/{w.max_jobs}
      </p>
      <div>
        <h4 className="font-semibold">Current jobs</h4>
        {!w.current_jobs.length && (
          <p className="text-muted">
            {w.state === "offline" ? "No recorded running jobs" : "No current jobs"}
          </p>
        )}
        {w.current_jobs.map((job) => (
          <div key={job.id} className="mt-1">
            {jobLink(job)}
            <p>
              {duration(job.elapsed_ms)} elapsed
              {w.state === "offline" ? " · worker offline, last known assignment" : ""}
            </p>
            <p className="whitespace-pre-wrap text-muted">
              {job.last_progress
                ? `${job.last_progress.text} · ${relativeTime(job.last_progress.created_at)}`
                : "No progress reported"}
            </p>
          </div>
        ))}
      </div>
      <div>
        <h4 className="font-semibold">Capabilities</h4>
        <p>Kinds: {w.kinds.join(", ") || "none"}</p>
        <p>
          Harness versions:{" "}
          {(["claude-code", "codex"] as const)
            .map((h) => `${h}: ${d?.versions?.[h] ?? "unknown"}`)
            .join(" · ")}
        </p>
        <p>
          Credentials present:{" "}
          {["gh", "claude", "codex", "sprite"]
            .map((c) => `${c}: ${w.credentials.includes(c) ? "yes" : "no"}`)
            .join(" · ")}
        </p>
        <p>Toolchains: {w.tools?.join(", ") || "not reported"}</p>
        <p>Managed repos: {w.repos.join(", ") || "none"}</p>
      </div>
      <div>
        <h4 className="font-semibold">Clones and disk</h4>
        <p>Cloned: {d?.checkouts ? d.checkouts.repos.join(", ") || "none" : "unknown"}</p>
        <p>
          Work dir:{" "}
          {d?.checkouts?.disk_mb == null ? "unknown" : `${d.checkouts.disk_mb.toLocaleString()} MB`}
          {d?.checkouts ? ` · measured ${relativeTime(d.checkouts.observed_at)}` : ""}
        </p>
        <p>Open worktrees: {d?.checkouts ? d.checkouts.worktrees.length : "unknown"}</p>
        {d?.checkouts?.worktrees.map((tree) => (
          <p key={`${tree.repo}/${tree.job_id}`} className="text-muted">
            {tree.repo} · {tree.job_id}
          </p>
        ))}
      </div>
      <div>
        <h4 className="font-semibold">Recent history</h4>
        <p>
          Last 24 hours: {w.recent.done} done · {w.recent.failed} failed
        </p>
        {!w.history.length && <p className="text-muted">No finished jobs</p>}
        {w.history.map((job) => (
          <p key={job.id}>
            {jobLink(job)} · {job.status} · {relativeTime(job.finished_at ?? job.created_at)}
          </p>
        ))}
        {w.last_failure && (
          <div className="mt-1 text-bad">
            Last failure: {jobLink(w.last_failure)}
            <p className="whitespace-pre-wrap">{w.last_failure.error ?? "No error reported"}</p>
          </div>
        )}
        <h4 className="mt-2 font-semibold">Restarts and self-updates</h4>
        {!w.restarts.length && <p className="text-muted">None recorded</p>}
        {w.restarts.map((job) => (
          <div key={job.id}>
            {jobLink(job)} · {job.status}
            <p className="whitespace-pre-wrap">{job.error ?? job.result?.done}</p>
          </div>
        ))}
      </div>
      <button
        type="button"
        onClick={() => void restart()}
        disabled={
          pending ||
          requested ||
          w.state === "offline" ||
          w.state === "updating" ||
          w.control_version !== 1 ||
          d?.started_at == null
        }
        className="rounded border border-line px-2 py-1 disabled:opacity-50"
      >
        {requested || w.restart_requested_at !== null ? "Restart requested" : "Restart when idle"}
      </button>
      {(w.control_version !== 1 || d?.started_at == null) && (
        <p className="text-muted">Upgrade this worker to enable restart requests.</p>
      )}
      {error && (
        <p role="alert" className="text-bad">
          Restart failed: {error}
        </p>
      )}
    </article>
  );
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
