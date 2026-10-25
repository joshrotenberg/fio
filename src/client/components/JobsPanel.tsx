import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { AttentionItem, Job, JobEvent, WorkerInfo } from "../../shared/jobs.ts";
import { answerOptions } from "../lib/answers.ts";
import { AuthError, api } from "../lib/api.ts";
import { relativeTime } from "./Panels.tsx";
import { TagChips } from "./Tags.tsx";

/** The queue: what is running, what waits, what finished, and where each one ran. */
export function JobsPanel({
  jobs,
  workers,
  usage,
  sprites = [],
}: {
  jobs: Job[];
  workers: WorkerInfo[];
  usage: Record<string, number>;
  sprites?: { name: string; last_wake: number | null; last_error: string | null }[];
}) {
  if (!jobs.length && !workers.length) return <p className="text-sm text-muted">No jobs yet</p>;
  const month = Object.entries(usage)
    .map(([h, n]) => `${h} ${n}`)
    .join(" · ");
  const fresh = (w: WorkerInfo) => Date.now() - w.last_seen < 90_000;
  return (
    <div className="flex flex-col gap-2">
      {workers.length > 0 && (
        <p className="text-xs text-muted">
          {workers
            .map(
              (w) =>
                `${w.id} (${w.place}${w.commit ? ` at ${w.commit.slice(0, 7)}` : ""}, ${w.running}/${w.max_jobs}${fresh(w) ? "" : ", silent"})`,
            )
            .join(" · ")}
        </p>
      )}
      {sprites.length > 0 && (
        <p className="text-xs text-muted">
          sprites:{" "}
          {sprites
            .map(
              (s) =>
                `${s.name}${s.last_wake ? ` (woken ${relativeTime(s.last_wake)})` : ""}${s.last_error ? " (wake failed)" : ""}`,
            )
            .join(" · ")}
        </p>
      )}
      {month && <p className="text-xs text-muted">this month: {month}</p>}
      {jobs.map((j) => (
        <JobRow key={j.id} job={j} />
      ))}
    </div>
  );
}

const DOT: Record<Job["status"], string> = {
  running: "bg-wait animate-pulse",
  queued: "bg-line",
  done: "bg-ok",
  failed: "bg-bad",
  cancelled: "bg-muted",
};

export function JobRow({ job, initiallyOpen = false }: { job: Job; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [detail, setDetail] = useState<Job>(job);
  const [error, setError] = useState("");
  useEffect(() => {
    setDetail(job);
  }, [job]);
  useEffect(() => {
    if (!open) return;
    let stop = false;
    const load = () =>
      api
        .job(job.id)
        .then((r) => {
          if (stop) return;
          setDetail(r.job);
          setEvents(r.events.slice(-12));
          setError("");
        })
        .catch((e) => {
          if (e instanceof AuthError) throw e;
          if (!stop) setError(e instanceof Error ? e.message : String(e));
        });
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [open, job.id]);
  const open_attention = detail.result?.attention.filter((a) => a.answer === null) ?? [];
  const label = job.input.command ?? job.input.prompt ?? "";
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 text-left"
      >
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-muted" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-muted" />
        )}
        <span
          role="img"
          aria-label={job.status}
          title={job.status}
          className={`h-2 w-2 shrink-0 rounded-full ${DOT[job.status]}`}
        />
        <span className="font-mono">{job.harness ?? job.kind}</span>
        {profileLabel(job) && <span className="shrink-0 text-muted">{profileLabel(job)}</span>}
        <span className="truncate text-muted">{job.project}</span>
        {open_attention.length > 0 && <span className="shrink-0 text-brand">needs you</span>}
        <span className="ml-auto shrink-0 text-muted">
          {relativeTime(job.finished_at ?? job.claimed_at ?? job.created_at)}
        </span>
      </button>
      <TagChips tags={job.tags} />
      {open && (
        <div className="ml-6 flex flex-col gap-1 py-1">
          {label ? <p className="truncate text-muted">{String(label)}</p> : null}
          <p className="text-muted">
            {job.status}
            {job.worker ? ` on ${job.worker} (${job.place})` : ""}
          </p>
          {error && (
            <p role="alert" className="text-bad">
              Could not load job: {error}
            </p>
          )}
          {detail.error && <p className="whitespace-pre-wrap text-bad">{detail.error}</p>}
          {detail.result && <Report job={detail} />}
          {events.length > 0 && (
            <pre className="max-h-40 overflow-auto rounded bg-paper p-2 text-[11px] leading-4">
              {events
                .map((e) => e.text)
                .filter(Boolean)
                .join("\n")}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function Report({ job }: { job: Job }) {
  const r = job.result;
  if (!r) return null;
  const rows: [string, string][] = [
    ["Done", r.done],
    ["Next", r.next],
    ["Blockers", r.blockers],
    ["Decisions", r.decisions],
    ["Snippet", r.snippet],
  ];
  return (
    <dl className="flex flex-col gap-1">
      {rows
        .filter(([, v]) => v)
        .map(([k, v]) => (
          <div key={k}>
            <dt className="font-semibold">{k}</dt>
            <dd className={`whitespace-pre-wrap ${k === "Snippet" ? "font-mono" : ""}`}>{v}</dd>
          </div>
        ))}
      {r.attention.map((a) => (
        <Attention key={a.id} job={job} item={a} />
      ))}
    </dl>
  );
}

function Attention({ job, item }: { job: Job; item: AttentionItem }) {
  const [answer, setAnswer] = useState(item.answer);
  const [text, setText] = useState("");
  const send = async (value: string) => {
    await api.answer(job.id, item.id, value);
    setAnswer(value);
  };
  return (
    <div className="rounded-lg border border-brand/40 p-2">
      <p>
        <span className="text-brand">{item.kind}</span> {item.text}
      </p>
      {answer !== null ? (
        <p className="text-muted">answered: {answer}</p>
      ) : (
        <div className="mt-1 flex flex-wrap gap-1">
          {answerOptions(item).map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => void send(o.value)}
              className={`rounded-full px-2 py-0.5 ${o.recommended ? "bg-accent text-white" : "border border-line bg-card"}${o.long ? " max-md:basis-full" : ""}`}
            >
              {o.label}
            </button>
          ))}
          {(item.kind === "question" || item.kind === "discuss") && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) void send(text.trim());
              }}
              className="flex w-full gap-1"
            >
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Answer"
                className="min-w-0 flex-1 rounded border border-line bg-card px-2 py-1"
              />
              <button type="submit" className="rounded bg-accent px-2 text-white">
                Send
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

/** "cheap/low" from a job's recorded profile, or nothing. */
function profileLabel(job: Job): string {
  const p = job.input.profile as { tier?: string; effort?: string; model?: string } | undefined;
  if (!p) return "";
  return p.model ? `${p.model}/${p.effort ?? ""}` : `${p.tier ?? ""}/${p.effort ?? ""}`;
}
