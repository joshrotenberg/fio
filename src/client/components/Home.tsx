import { AlertTriangle, Check, CircleDot, GitMerge, MessageCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { Job } from "../../shared/jobs.ts";
import type { Dashboard, Status } from "../../shared/schema.ts";
import { type ActionView, api, type JobsView, type WatchView } from "../lib/api.ts";
import { ActivityPanels, EnvironmentPanels, Repos, relativeTime } from "./Panels.tsx";

/**
 * The home screen: what needs the person, what is moving, the repos, what changed lately,
 * and the details underneath. fio does most of the work; this is where you watch it and
 * step in.
 */
export function Home({
  status,
  dashboard,
  jobs,
  watch,
  actions,
  lastVisit,
  onChange,
  onRefresh,
  refreshing,
  onDiscuss,
}: {
  status: Status | null;
  dashboard: Dashboard | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  lastVisit: number;
  onChange: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** Open the chat with a message ready to send. */
  onDiscuss: (text: string) => void;
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4">
      <HealthLine status={status} jobs={jobs} watch={watch} />
      <NeedsYou
        jobs={jobs}
        watch={watch}
        actions={actions}
        onChange={onChange}
        onDiscuss={onDiscuss}
      />
      <InFlight dashboard={dashboard} jobs={jobs} watch={watch} />
      <Section title="Repos">
        {dashboard ? <Repos dashboard={dashboard} /> : <Muted>Loading</Muted>}
      </Section>
      <Lately jobs={jobs} actions={actions} since={lastVisit} />
      <Details>
        <EnvironmentPanels status={status} />
        <ActivityPanels
          status={status}
          dashboard={dashboard}
          jobs={jobs}
          watch={watch}
          onRefresh={onRefresh}
          refreshing={refreshing}
        />
      </Details>
    </div>
  );
}

const DAY = 24 * 3600_000;

/** `bb health` in one line: model, last tick, workers, queue, failures today. */
function HealthLine({
  status,
  jobs,
  watch,
}: {
  status: Status | null;
  jobs: JobsView | null;
  watch: WatchView | null;
}) {
  if (!status || !jobs) return <p className="text-xs text-muted">Loading</p>;
  const live = jobs.workers.filter((w) => jobs.live.includes(w.id));
  const queued = jobs.jobs.filter((j) => j.status === "queued").length;
  const running = jobs.jobs.filter((j) => j.status === "running").length;
  const failed = jobs.jobs.filter(
    (j) => j.status === "failed" && (j.finished_at ?? 0) > Date.now() - DAY,
  ).length;
  const tick = watch?.last ? relativeTime(watch.last.at) : "no tick yet";
  const parts: [string, boolean][] = [
    [`${status.capo.model}`, true],
    [`tick ${tick}`, Boolean(watch?.last) && Date.now() - (watch?.last?.at ?? 0) < 25 * 60_000],
    [`${live.length} worker${live.length === 1 ? "" : "s"}`, live.length > 0 || queued === 0],
    [`${running} running, ${queued} queued`, true],
    [`${failed} failed today`, failed === 0],
  ];
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {parts.map(([text, ok]) => (
        <span key={text} className={ok ? "text-muted" : "text-wait"}>
          {text}
        </span>
      ))}
    </p>
  );
}

const ACTION_VERB: Record<string, string> = {
  implement_issue: "Implement",
  review_pr: "Review",
  address_review: "Address the review on",
  fix_checks: "Fix checks on",
  resolve_conflicts: "Resolve conflicts on",
  check_pr: "Check",
  ready_pr: "Mark ready",
  merge_pr: "Merge",
};

/** Everything waiting on the person, answerable in place. */
function NeedsYou({
  jobs,
  watch,
  actions,
  onChange,
  onDiscuss,
}: {
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  onChange: () => void;
  onDiscuss: (text: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await f();
      onChange();
    } finally {
      setBusy(null);
    }
  };
  const proposals = (watch?.work ?? []).filter((w) => w.status === "proposed");
  const cards = actions.filter((a) => a.status === "proposed");
  const attention = (jobs?.jobs ?? []).flatMap((j) =>
    (j.result?.attention ?? []).filter((a) => a.answer === null).map((a) => ({ job: j, item: a })),
  );
  const failed = (jobs?.jobs ?? []).filter(
    (j) => j.status === "failed" && (j.finished_at ?? 0) > Date.now() - DAY,
  );
  const count = proposals.length + cards.length + attention.length + failed.length;

  return (
    <Section title="Needs you" count={count}>
      {count === 0 && <Muted>Nothing. fio is handling it.</Muted>}
      {cards.map((a) => (
        <Item
          key={a.id}
          icon={<CircleDot size={14} className="text-brand" />}
          title={a.summary}
          detail={`write waiting for confirmation, ${relativeTime(a.created_at)}`}
        >
          <Button
            primary
            disabled={busy === a.id}
            onClick={() => void run(a.id, () => api.action(a.id, "confirm"))}
          >
            Confirm
          </Button>
          <Button
            disabled={busy === a.id}
            onClick={() => void run(a.id, () => api.action(a.id, "dismiss"))}
          >
            Dismiss
          </Button>
        </Item>
      ))}
      {attention.map(({ job, item }) => (
        <AttentionRow
          key={`${job.id}-${item.id}`}
          job={job}
          item={item}
          onChange={onChange}
          onDiscuss={onDiscuss}
        />
      ))}
      {failed.map((j) => (
        <Item
          key={j.id}
          icon={<AlertTriangle size={14} className="text-bad" />}
          title={`${j.kind} on ${j.project} failed`}
          detail={`${firstLine(j.error)} (${j.id.slice(0, 8)}, ${relativeTime(j.finished_at ?? j.created_at)})`}
        >
          <Button
            onClick={() =>
              onDiscuss(
                `Job ${j.id.slice(0, 8)} (${j.kind} on ${j.project}) failed: ${firstLine(j.error)}. What happened, and what should we do?`,
              )
            }
          >
            Discuss
          </Button>
        </Item>
      ))}
      {proposals.map((w) => (
        <Item
          key={w.id}
          icon={<CircleDot size={14} className="text-accent" />}
          title={
            <>
              {ACTION_VERB[w.action] ?? w.action}{" "}
              <a href={w.url} target="_blank" rel="noreferrer" className="hover:underline">
                {w.repo.split("/")[1]}#{w.number}
              </a>{" "}
              <span className="text-muted">{w.title}</span>
            </>
          }
          detail={`asks because ${w.reason}`}
        >
          <Button
            primary
            disabled={busy === w.id}
            onClick={() => void run(w.id, () => api.work(w.id, "approve"))}
          >
            Go
          </Button>
          <Button
            disabled={busy === w.id}
            onClick={() => void run(w.id, () => api.work(w.id, "dismiss"))}
          >
            Not now
          </Button>
        </Item>
      ))}
    </Section>
  );
}

function AttentionRow({
  job,
  item,
  onChange,
  onDiscuss,
}: {
  job: Job;
  item: NonNullable<Job["result"]>["attention"][number];
  onChange: () => void;
  onDiscuss: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const answer = async (value: string) => {
    await api.answer(job.id, item.id, value);
    onChange();
  };
  const options = item.options.length
    ? item.options
    : item.kind === "approval"
      ? ["yes", "no"]
      : [];
  return (
    <Item
      icon={<MessageCircle size={14} className="text-brand" />}
      title={item.text}
      detail={`${item.kind} from ${job.kind} on ${job.project}, ${relativeTime(job.finished_at ?? job.created_at)}`}
    >
      {options.map((o) => (
        <Button key={o} onClick={() => void answer(o)}>
          {o}
        </Button>
      ))}
      {item.kind === "question" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void answer(text.trim());
          }}
          className="flex min-w-0 flex-1 gap-1"
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Answer"
            className="min-w-0 flex-1 rounded-lg border border-line bg-paper px-2 py-1 text-xs"
          />
        </form>
      )}
      {item.kind === "discuss" && <Button onClick={() => onDiscuss(item.text)}>Discuss</Button>}
    </Item>
  );
}

const STEP_NOW: Record<string, string> = {
  check_pr: "checking",
  review_pr: "in review",
  address_review: "addressing review",
  fix_checks: "fixing checks",
  resolve_conflicts: "resolving conflicts",
  implement_issue: "building",
};

const STEP_NEXT: Record<string, string> = {
  check_pr: "check next",
  review_pr: "review next",
  address_review: "changes requested",
  fix_checks: "checks failing",
  resolve_conflicts: "conflicts",
  ready_pr: "ready to mark",
  merge_pr: "ready to merge",
};

/** Open PRs with their step in the lifecycle, then jobs running and queued. */
function InFlight({
  dashboard,
  jobs,
  watch,
}: {
  dashboard: Dashboard | null;
  jobs: JobsView | null;
  watch: WatchView | null;
}) {
  const active = (jobs?.jobs ?? []).filter((j) => j.status === "running" || j.status === "queued");
  const pulls = (dashboard?.repos ?? []).flatMap((r) =>
    r.pulls.map((p) => ({ repo: `${r.owner}/${r.name}`, pull: p })),
  );
  const step = (repo: string, number: number): [string, "now" | "you" | "next" | "idle"] => {
    const job = active.find((j) => j.project === repo && Number(j.input.number) === number);
    if (job) return [STEP_NOW[String(job.input.action)] ?? job.kind, "now"];
    const c = watch?.last?.candidates.find(
      (x) => x.repo === repo && x.number === number && x.action !== "implement_issue",
    );
    if (!c) return ["waiting", "idle"];
    if (c.verdict === "ask") return [`${STEP_NEXT[c.action] ?? c.action}, waiting for you`, "you"];
    if (c.verdict === "skip") return [`held: ${c.reason}`, "idle"];
    return [STEP_NEXT[c.action] ?? c.action, "next"];
  };
  const pullJobs = new Set(pulls.map((p) => `${p.repo}#${p.pull.number}`));
  const otherJobs = active.filter((j) => !pullJobs.has(`${j.project}#${Number(j.input.number)}`));
  return (
    <Section title="In flight" count={pulls.length + otherJobs.length}>
      {pulls.length + otherJobs.length === 0 && <Muted>Nothing open.</Muted>}
      {pulls.map(({ repo, pull }) => {
        const [label, kind] = step(repo, pull.number);
        return (
          <div key={`${repo}#${pull.number}`} className="flex items-center gap-2 text-sm">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${kind === "now" ? "animate-pulse bg-wait" : kind === "you" ? "bg-brand" : kind === "next" ? "bg-accent" : "bg-line"}`}
            />
            <a
              href={pull.url}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 truncate hover:underline"
            >
              <span className="text-muted">
                {repo.split("/")[1]}#{pull.number}
              </span>{" "}
              {pull.title}
            </a>
            <span
              className={`ml-auto shrink-0 text-xs ${kind === "you" ? "text-brand" : "text-muted"}`}
            >
              {label}
            </span>
          </div>
        );
      })}
      {otherJobs.map((j) => (
        <div key={j.id} className="flex items-center gap-2 text-sm">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${j.status === "running" ? "animate-pulse bg-wait" : "bg-line"}`}
          />
          <span className="min-w-0 truncate">
            <span className="font-mono text-xs">{j.harness ?? j.kind}</span>{" "}
            <span className="text-muted">{j.project}</span> {jobLabel(j)}
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted">
            {j.status} {relativeTime(j.claimed_at ?? j.created_at)}
          </span>
        </div>
      ))}
    </Section>
  );
}

/** What happened since the last visit: merges and other writes, and finished jobs. */
function Lately({
  jobs,
  actions,
  since: lastVisit,
}: {
  jobs: JobsView | null;
  actions: ActionView[];
  since: number;
}) {
  // A visit under an hour ago (a reload) would show nothing; show the last day then.
  const recent = Date.now() - lastVisit < 3600_000;
  const since = recent ? Date.now() - DAY : lastVisit;
  const writes = actions.filter((a) => a.status === "done" && (a.resolved_at ?? 0) > since);
  const finished = (jobs?.jobs ?? []).filter(
    (j) => j.status === "done" && (j.finished_at ?? 0) > since,
  );
  return (
    <Section
      title={recent ? "Last day" : "Since you were here"}
      count={writes.length + finished.length}
    >
      {writes.length + finished.length === 0 && (
        <Muted>Nothing new since {relativeTime(since)}.</Muted>
      )}
      {writes.map((a) => (
        <div key={a.id} className="flex items-center gap-2 text-sm">
          {a.kind === "merge_pr" ? (
            <GitMerge size={14} className="shrink-0 text-ok" />
          ) : (
            <Check size={14} className="shrink-0 text-ok" />
          )}
          <span className="min-w-0 truncate">{a.summary}</span>
          <span className="ml-auto shrink-0 text-xs text-muted">
            {relativeTime(a.resolved_at ?? a.created_at)}
          </span>
        </div>
      ))}
      {finished.map((j) => (
        <div key={j.id} className="flex items-center gap-2 text-sm">
          <Check size={14} className="shrink-0 text-muted" />
          <span className="min-w-0 truncate">
            <span className="font-mono text-xs">{j.harness ?? j.kind}</span>{" "}
            <span className="text-muted">{j.project}</span> {firstLine(j.result?.done ?? "")}
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted">
            {relativeTime(j.finished_at ?? j.created_at)}
          </span>
        </div>
      ))}
    </Section>
  );
}

function Details({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="text-xs text-muted hover:text-ink"
      >
        {open ? "Hide details" : "Details: environment, context, records, watch log, jobs"}
      </button>
      {open && <div className="mt-3 grid gap-3 md:grid-cols-2">{children}</div>}
    </section>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="flex items-baseline gap-2 text-sm font-semibold">
        {title}
        {count ? <span className="text-xs font-normal text-muted">{count}</span> : null}
      </h2>
      {children}
    </section>
  );
}

function Item({
  icon,
  title,
  detail,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-card px-3 py-2">
      <div className="flex items-start gap-2 text-sm">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <span className="min-w-0">{title}</span>
      </div>
      <p className="pl-6 text-xs text-muted">{detail}</p>
      {children && <div className="flex flex-wrap items-center gap-1.5 pl-6">{children}</div>}
    </div>
  );
}

function Button({
  children,
  onClick,
  primary,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded-full px-3 py-1 text-xs disabled:opacity-50 ${primary ? "bg-accent text-white" : "border border-line bg-paper"}`}
    >
      {children}
    </button>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

function firstLine(s: string | null | undefined): string {
  const line = (s ?? "").trim().split("\n")[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}...` : line;
}

function jobLabel(j: Job): string {
  const verb = STEP_NOW[String(j.input.action)];
  const n = j.input.number;
  if (verb && n) return `${verb} #${n}`;
  const text = String(j.input.prompt ?? j.input.command ?? "");
  return firstLine(text).slice(0, 60);
}
