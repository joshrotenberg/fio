import { AlertTriangle, Check, CircleDot, GitMerge, MessageCircle } from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import type { Changes } from "../../shared/changes.ts";
import type { Job } from "../../shared/jobs.ts";
import type { Outputs } from "../../shared/outputs.ts";
import type { Dashboard, ItemContext, Status } from "../../shared/schema.ts";
import type { TagView } from "../../shared/tags.ts";
import { answerOptions } from "../lib/answers.ts";
import { type ActionView, AuthError, api, type JobsView, type WatchView } from "../lib/api.ts";
import { actionContext, jobContext, proposalContext, pullContext } from "../lib/discussion.ts";
import {
  errorMessage,
  type Folded,
  foldFailures,
  jobKey,
  transient,
  writeKey,
} from "../lib/failures.ts";
import { proposalBody } from "./Chat.tsx";
import { ChatAbout } from "./ChatAbout.tsx";
import { ActivityPanels, EnvironmentPanels, Repos, relativeTime } from "./Panels.tsx";
import { Linked, RefLink } from "./Refs.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";
import { TagChips, TagFilter, TagNavigation, TagResults } from "./Tags.tsx";

const WorkersPanel = lazy(() =>
  import("./WorkersPanel.tsx").then((m) => ({ default: m.WorkersPanel })),
);

/**
 * The home screen: what needs the person, what is moving, the repos, what changed lately,
 * and the details underneath. fio does most of the work; this is where you watch it and
 * step in. A filter bar narrows everything to one repo or one kind of item, and every row
 * that mixes repos carries the repo's tag.
 */
export function Home({
  status,
  dashboard,
  changes,
  outputs,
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
  changes: Changes | null;
  outputs?: Outputs | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  lastVisit: number;
  onChange: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** Open the chat and start a turn with this item snapshot. */
  onDiscuss: (context: ItemContext) => void;
}) {
  const [workersOpen, setWorkersOpen] = useState(false);
  const closeWorkers = useCallback(() => setWorkersOpen(false), []);
  const [filter, setFilter] = useStored<Filter>("fio.filter", {
    repo: "all",
    kind: "all",
    sort: "newest",
  });
  const parentTags = useContext(TagNavigation);
  const [localTags, setLocalTags] = useState<string[]>([]);
  const selected = parentTags?.selected ?? localTags;
  const select = parentTags?.select ?? setLocalTags;
  const [tagView, setTagView] = useState<TagView | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);
  const [expand, setExpand] = useState(0);
  const [tagKind, setTagKind] = useState("all");
  const selection = JSON.stringify(selected);
  useEffect(() => {
    let active = true;
    setTagView(null);
    setTagError(null);
    setTagKind("all");
    const load = () =>
      api
        .tags(JSON.parse(selection) as string[], expand)
        .then((view) => {
          if (active) {
            setTagView(view);
            setTagError(null);
          }
        })
        .catch((e) => {
          if (e instanceof AuthError) throw e;
          if (active) setTagError(e instanceof Error ? e.message : String(e));
        });
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [selection, expand]);
  const repos = (dashboard?.repos ?? []).map((r) => `${r.owner}/${r.name}`);
  const shown = (repo: string) => filter.repo === "all" || repo === filter.repo;
  return (
    <TagNavigation value={{ selected, select }}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4">
        <HealthLine
          status={status}
          actions={actions}
          onFilter={(kind) => setFilter({ ...filter, kind })}
          jobs={jobs}
          watch={watch}
          onWorkers={() => setWorkersOpen(true)}
          workersOpen={workersOpen}
        />
        {workersOpen && (
          <Suspense fallback={<Muted>Loading workers</Muted>}>
            <WorkersPanel onClose={closeWorkers} />
          </Suspense>
        )}
        <FilterBar
          repos={repos}
          filter={filter}
          onChange={setFilter}
          tagKinds={
            selected.length
              ? [...new Set((tagView?.items ?? []).map((item) => item.kind))].sort()
              : undefined
          }
          tagKind={tagKind}
          onTagKind={setTagKind}
        />
        <TagFilter view={tagView} selected={selected} select={select} />
        {selected.length ? (
          <TagResults
            view={tagView}
            expand={expand}
            onExpand={setExpand}
            error={tagError}
            items={(tagView?.items ?? []).filter(
              (item) => shown(item.project) && (tagKind === "all" || item.kind === tagKind),
            )}
          />
        ) : (
          <>
            <NeedsYou
              jobs={jobs}
              watch={watch}
              actions={actions}
              filter={filter}
              onChange={onChange}
              onDiscuss={onDiscuss}
            />
            {(filter.kind === "all" || filter.kind === "flight") && (
              <InFlight
                dashboard={dashboard}
                jobs={jobs}
                watch={watch}
                shown={shown}
                onDiscuss={onDiscuss}
              />
            )}
            {(filter.kind === "all" || filter.kind === "releases") && (
              <Section title="Releases">
                {(dashboard?.repos ?? [])
                  .filter((r) => shown(`${r.owner}/${r.name}`) && r.pulls.some((p) => p.release))
                  .map((r) => (
                    <div key={`${r.owner}/${r.name}`} className="space-y-2">
                      <h3 className="text-sm font-medium">
                        {r.owner}/{r.name}
                      </h3>
                      {r.pulls
                        .filter((p) => p.release)
                        .map((p) => (
                          <Item
                            key={p.number}
                            repo={`${r.owner}/${r.name}`}
                            tags={p.tags}
                            icon={<GitMerge size={14} />}
                            title={
                              <RefLink
                                to={{ repo: `${r.owner}/${r.name}`, number: p.number, url: p.url }}
                                className="hover:underline"
                              >
                                #{p.number} {p.title}
                              </RefLink>
                            }
                            detail={`checks ${p.checks}, ${p.mergeable}`}
                            onDiscuss={() => onDiscuss(pullContext(`${r.owner}/${r.name}`, p))}
                          >
                            {p.release && (
                              <ReleaseDetails
                                release={p.release}
                                repo={`${r.owner}/${r.name}`}
                                check={
                                  watch?.work.find(
                                    (w) =>
                                      w.repo === `${r.owner}/${r.name}` && w.number === p.number,
                                  )?.release_check
                                }
                              />
                            )}
                          </Item>
                        ))}
                    </div>
                  ))}
                {dashboard &&
                  !dashboard.repos.some(
                    (r) => shown(`${r.owner}/${r.name}`) && r.pulls.some((p) => p.release),
                  ) && <Muted>No pending releases.</Muted>}
              </Section>
            )}
            {filter.kind === "all" && (
              <Section title="Repos">
                {dashboard ? (
                  <Repos
                    onDiscuss={onDiscuss}
                    dashboard={{
                      ...dashboard,
                      repos: dashboard.repos.filter((r) => shown(`${r.owner}/${r.name}`)),
                    }}
                  />
                ) : (
                  <Muted>Loading</Muted>
                )}
              </Section>
            )}
            {(filter.kind === "all" || filter.kind === "lately") && (
              <Lately
                jobs={jobs}
                actions={actions}
                since={lastVisit}
                shown={shown}
                sort={filter.sort}
                onDiscuss={onDiscuss}
              />
            )}
            {filter.kind === "all" && (
              <Details>
                <EnvironmentPanels status={status} />
                <ActivityPanels
                  status={status}
                  dashboard={dashboard}
                  changes={changes}
                  outputs={outputs ?? null}
                  jobs={jobs}
                  watch={watch}
                  onRefresh={onRefresh}
                  refreshing={refreshing}
                />
              </Details>
            )}
          </>
        )}
      </div>
    </TagNavigation>
  );
}

// --- filtering and sorting -------------------------------------------------------------

const KINDS = [
  ["all", "Everything"],
  ["writes", "Writes"],
  ["questions", "Questions"],
  ["failures", "Failures"],
  ["proposals", "Proposals"],
  ["flight", "In flight"],
  ["releases", "Releases"],
  ["lately", "Lately"],
] as const;
type Kind = (typeof KINDS)[number][0];
type Sort = "newest" | "oldest" | "repo";
type Filter = { repo: string; kind: Kind; sort: Sort };

function FilterBar({
  repos,
  filter,
  onChange,
  tagKinds,
  tagKind,
  onTagKind,
}: {
  repos: string[];
  filter: Filter;
  onChange: (f: Filter) => void;
  tagKinds?: string[];
  tagKind: string;
  onTagKind: (kind: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1.5">
        <Chip on={filter.repo === "all"} onClick={() => onChange({ ...filter, repo: "all" })}>
          All repos
        </Chip>
        {repos.map((r) => (
          <Chip key={r} on={filter.repo === r} onClick={() => onChange({ ...filter, repo: r })}>
            <RepoTag repo={r} bare />
          </Chip>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {tagKinds
          ? ["all", ...tagKinds].map((kind) => (
              <Chip key={kind} on={tagKind === kind} onClick={() => onTagKind(kind)}>
                {kind === "all" ? "All kinds" : kind}
              </Chip>
            ))
          : KINDS.map(([k, label]) => (
              <Chip key={k} on={filter.kind === k} onClick={() => onChange({ ...filter, kind: k })}>
                {label}
              </Chip>
            ))}
        {!tagKinds && (
          <select
            value={filter.sort}
            onChange={(e) => onChange({ ...filter, sort: e.target.value as Sort })}
            aria-label="Sort"
            className="ml-auto rounded-full border border-line bg-paper px-2 py-1 text-xs"
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="repo">By repo</option>
          </select>
        )}
      </div>
    </div>
  );
}

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-2.5 py-0.5 text-xs ${on ? "bg-accent text-white" : "border border-line bg-paper text-muted hover:text-ink"}`}
    >
      {children}
    </button>
  );
}

/** A repo's short name in a color derived from its full name, so mixed lists group by eye. */
export function RepoTag({ repo, bare }: { repo: string; bare?: boolean }) {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const name = repo.split("/")[1] ?? repo;
  if (bare) return <span style={{ color: `hsl(${h} 65% 55%)` }}>{name}</span>;
  return (
    <span
      title={repo}
      className="inline-block shrink-0 rounded-md px-1.5 text-[11px] font-medium leading-5"
      style={{ color: `hsl(${h} 65% 55%)`, backgroundColor: `hsl(${h} 65% 55% / 0.14)` }}
    >
      {name}
    </span>
  );
}

function sortRows<T extends { repo: string; at: number }>(rows: T[], sort: Sort): T[] {
  const out = [...rows];
  if (sort === "oldest") out.sort((a, b) => a.at - b.at);
  else if (sort === "repo") out.sort((a, b) => a.repo.localeCompare(b.repo) || b.at - a.at);
  else out.sort((a, b) => b.at - a.at);
  return out;
}

/** State kept per device, with a fallback when storage is not available. */
function useStored<T>(key: string, fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
    } catch {
      return fallback;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }, [key, value]);
  return [value, setValue];
}

// --- sections ---------------------------------------------------------------------------

const DAY = 24 * 3600_000;

/**
 * `bb health` in one line: model, last tick, workers, queue, failures today. The queue and
 * failure counts open their filters, and what is running is named under the line.
 */
function HealthLine({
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
  ];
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

const ACTION_VERB: Record<string, string> = {
  implement_issue: "Implement",
  check_release: "Check release",
  regenerate_release: "Regenerate release",
  review_pr: "Review",
  address_review: "Address the review on",
  fix_checks: "Fix checks on",
  resolve_conflicts: "Resolve conflicts on",
  check_pr: "Check",
  ready_pr: "Mark ready",
  merge_pr: "Merge",
};

/** What a write does, as a noun phrase for "merge failed 3 times". */
const WRITE_NOUN: Record<string, string> = {
  merge_pr: "merge",
  merge_pull_request: "merge",
  ready_pr: "mark ready",
  file_issue: "filing the issue",
  comment_on_issue: "comment",
  open_pull_request: "opening the PR",
};

const writeNoun = (kind: string) => WRITE_NOUN[kind] ?? kind.replaceAll("_", " ");

/** Writes that failed in the last day and have not gone through since, one group per write. */
function failedWrites(actions: ActionView[]): Folded<ActionView>[] {
  return foldFailures(
    actions.filter(
      (x) =>
        x.status === "done" ||
        (x.status === "failed" && (x.resolved_at ?? x.created_at) > Date.now() - DAY),
    ),
    (x) => ({
      key: writeKey(x.kind, x.input),
      at: x.resolved_at ?? x.created_at,
      ok: x.status === "done",
    }),
  );
}

/** Jobs that failed in the last day at work no later job finished, one group per piece of work. */
function failedJobs(jobs: JobsView | null): Folded<Job>[] {
  return foldFailures(
    (jobs?.jobs ?? []).filter(
      (j) =>
        j.status === "done" || (j.status === "failed" && (j.finished_at ?? 0) > Date.now() - DAY),
    ),
    (j) => ({ key: jobKey(j), at: j.finished_at ?? j.created_at, ok: j.status === "done" }),
  );
}

const times = (n: number) => (n > 1 ? ` ${n} times, last` : ",");

function writeFailureLine(g: Folded<ActionView>): string {
  const a = g.latest;
  return `${writeNoun(a.kind)} failed${times(g.count)} ${relativeTime(a.resolved_at ?? a.created_at)}: ${errorMessage(a.error)}`;
}

function jobFailureLine(g: Folded<Job>): string {
  const j = g.latest;
  const what = STEP_NOW[String(j.input.action)] ?? "";
  return `${j.harness ?? j.kind}${what ? ` ${what}` : ""} failed${times(g.count)} ${relativeTime(j.finished_at ?? j.created_at)}: ${errorMessage(j.error)}`;
}

/** A write waiting for confirmation, or one that failed when it ran, with what it would say. */
export function WriteCard({
  action: a,
  busy = false,
  error,
  run = async () => {},
  onDiscuss,
  failures = 1,
  failedIds,
  history,
}: {
  action: ActionView;
  onDiscuss?: (context: ItemContext) => void;
  /** How many times this write failed on the same target since it last went through. */
  failures?: number;
  /** Every failed attempt of this write, so Dismiss sets them all aside. */
  failedIds?: string[];
  /** Earlier failures on the same target, shown under the card. */
  history?: History[];
  busy?: boolean;
  /** Why the last confirm or dismiss request did not go through; the buttons stay for a retry. */
  error?: string;
  run?: (key: string, f: () => Promise<unknown>) => Promise<void>;
}) {
  const repo = String(a.input.repo ?? "fio");
  const failed = a.status === "failed";
  const body = proposalBody(a.input);
  const ids = failedIds?.length ? failedIds : [a.id];
  return (
    <Item
      repo={repo}
      tags={a.tags}
      onDiscuss={onDiscuss ? () => onDiscuss(withHistory(actionContext(a), history)) : undefined}
      icon={
        failed ? (
          <AlertTriangle size={14} className="text-bad" />
        ) : (
          <CircleDot size={14} className="text-brand" />
        )
      }
      title={a.summary}
      detail={
        failed
          ? `${writeNoun(a.kind)} failed${times(failures)} ${relativeTime(a.resolved_at ?? a.created_at)}: ${errorMessage(a.error)}`
          : `write waiting for confirmation, ${relativeTime(a.created_at)}`
      }
      history={history?.map((h) => h.line)}
    >
      {body && !failed && (
        <p className="basis-full whitespace-pre-wrap text-xs text-muted">
          <Linked text={body} repo={repo} />
        </p>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs text-bad">
          Request failed: {error}
        </p>
      )}
      {failed ? (
        <>
          {transient(a.error) && (
            <Button
              primary
              disabled={busy}
              onClick={() =>
                void run(a.id, async () => {
                  await api.action(a.id, "retry");
                  for (const id of ids) if (id !== a.id) await api.action(id, "dismiss");
                })
              }
            >
              Try again
            </Button>
          )}
          <Button
            disabled={busy}
            onClick={() =>
              void run(a.id, async () => {
                for (const id of ids) await api.action(id, "dismiss");
              })
            }
          >
            Dismiss
          </Button>
        </>
      ) : (
        <>
          <Button
            primary
            disabled={busy}
            onClick={() => void run(a.id, () => api.action(a.id, "confirm"))}
          >
            Confirm
          </Button>
          <Button disabled={busy} onClick={() => void run(a.id, () => api.action(a.id, "dismiss"))}>
            Dismiss
          </Button>
        </>
      )}
    </Item>
  );
}

type NeedKind = Exclude<Kind, "all" | "flight" | "lately" | "releases">;

/** A failure on the same target as a card: the line it shows, and the full text for the chat. */
type History = { line: string; context: string };

/** An item's chat context with the failures on its card, so the capo sees all of it. */
function withHistory(c: ItemContext, history: History[] = []): ItemContext {
  if (!history.length) return c;
  const text = `${c.text}\n\nAlso on this card:\n${history.map((h) => h.context).join("\n\n")}`;
  return { ...c, text: text.length > 12000 ? `${text.slice(0, 11997)}...` : text };
}

/** One row waiting on the person, before rows about the same target share a card. */
type Need = {
  key: string;
  /** Rows about the same repo and number share one card. */
  target: string;
  repo: string;
  at: number;
  kind: NeedKind;
  /** Lower leads: a proposal, then a waiting write, a question, a failed write, a failed job. */
  rank: number;
  /** This row as one line under another row's card, when it is a failure. */
  history?: History;
  /** A note from a job with nothing to choose; these collect in their own group. */
  note?: boolean;
  render: (history: History[]) => ReactNode;
};

const OLD = 12 * 3600_000;

/**
 * Everything waiting on the person, answerable in place, filtered and sorted. Rows about the
 * same issue or PR share one card led by the thing to decide, with failures as lines under it.
 * Notes from jobs and anything older than twelve hours fold away under the current items.
 */
function NeedsYou({
  jobs,
  watch,
  actions,
  filter,
  onChange,
  onDiscuss,
}: {
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  filter: Filter;
  onChange: () => void;
  onDiscuss: (context: ItemContext) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key);
    setErrors(({ [key]: _, ...rest }) => rest);
    try {
      await f();
      onChange();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setErrors((x) => ({ ...x, [key]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(null);
    }
  };
  const target = (repo: string, n: unknown, fallback: string) =>
    n === undefined || n === null || n === "" ? fallback : `${repo}#${String(n)}`;
  const all: Need[] = [];
  for (const w of (watch?.work ?? []).filter((x) => x.status === "proposed")) {
    all.push({
      key: w.id,
      target: target(w.repo, w.number, w.id),
      repo: w.repo,
      at: w.updated_at,
      kind: "proposals",
      rank: 0,
      render: (history) => (
        <Item
          repo={w.repo}
          tags={w.tags}
          onDiscuss={() => onDiscuss(withHistory(proposalContext(w), history))}
          icon={<CircleDot size={14} className="text-accent" />}
          title={
            <>
              {ACTION_VERB[w.action] ?? w.action}{" "}
              <RefLink
                to={{ repo: w.repo, number: w.number, url: w.url }}
                className="hover:underline"
              >
                #{w.number}
              </RefLink>{" "}
              <span className="text-muted">
                <Linked text={w.title} repo={w.repo} />
              </span>
            </>
          }
          detail={`asks because ${w.reason}${w.error ? `; last attempt: ${w.error}` : ""}`}
          history={history.map((h) => h.line)}
        >
          {w.release && (
            <ReleaseDetails release={w.release} repo={w.repo} check={w.release_check} />
          )}
          {errors[w.id] && (
            <p role="alert" className="basis-full text-xs text-bad">
              Request failed: {errors[w.id]}
            </p>
          )}
          <Button
            primary
            disabled={
              busy === w.id || Boolean(w.action === "merge_pr" && w.release?.pending.length)
            }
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
      ),
    });
  }
  for (const a of actions.filter((x) => x.status === "proposed")) {
    const repo = String(a.input.repo ?? "fio");
    all.push({
      key: a.id,
      target: target(repo, a.input.number, a.id),
      repo,
      at: a.created_at,
      kind: "writes",
      rank: 1,
      render: (history) => (
        <WriteCard
          action={a}
          busy={busy === a.id}
          error={errors[a.id]}
          run={run}
          onDiscuss={onDiscuss}
          history={history}
        />
      ),
    });
  }
  // Unanswered questions are loaded apart from the bounded job history so none age out of view.
  const seenJobs = new Set((jobs?.jobs ?? []).map((j) => j.id));
  const withOpen = [
    ...(jobs?.jobs ?? []),
    ...(jobs?.open_attention ?? []).filter((j) => !seenJobs.has(j.id)),
  ];
  for (const j of withOpen) {
    for (const item of (j.result?.attention ?? []).filter((x) => x.answer === null)) {
      const key = `${j.id}-${item.id}`;
      all.push({
        key,
        target: key,
        repo: j.project,
        at: j.finished_at ?? j.created_at,
        kind: "questions",
        rank: 2,
        note: item.kind === "discuss" && item.options.length === 0,
        render: () => (
          <AttentionRow job={j} item={item} onChange={onChange} onDiscuss={onDiscuss} />
        ),
      });
    }
  }
  for (const g of failedWrites(actions)) {
    const a = g.latest;
    const repo = String(a.input.repo ?? "fio");
    all.push({
      key: a.id,
      target: target(repo, a.input.number, writeKey(a.kind, a.input)),
      repo,
      at: a.resolved_at ?? a.created_at,
      kind: "failures",
      rank: 3,
      history: {
        line: writeFailureLine(g),
        context: `${a.summary}: ${writeNoun(a.kind)} failed${times(g.count)} ${relativeTime(a.resolved_at ?? a.created_at)}.\n${a.error ?? ""}`,
      },
      render: (history) => (
        <WriteCard
          action={a}
          busy={busy === a.id}
          error={errors[a.id]}
          run={run}
          onDiscuss={onDiscuss}
          failures={g.count}
          failedIds={g.all.map((x) => x.id)}
          history={history}
        />
      ),
    });
  }
  for (const g of failedJobs(jobs)) {
    const j = g.latest;
    all.push({
      key: j.id,
      target: target(j.project, j.input.number, j.id),
      repo: j.project,
      at: j.finished_at ?? j.created_at,
      kind: "failures",
      rank: 4,
      history: {
        line: jobFailureLine(g),
        context: `${jobFailureLine(g)}\nJob ${j.id}. Full error:\n${j.error ?? ""}`,
      },
      render: (history) => (
        <Item
          repo={j.project}
          tags={j.tags}
          onDiscuss={() => onDiscuss(withHistory(jobContext(j), history))}
          icon={<AlertTriangle size={14} className="text-bad" />}
          title={`${j.kind} failed${g.count > 1 ? ` ${g.count} times` : ""}`}
          detail={`${errorMessage(j.error)} (${j.id.slice(0, 8)}, ${g.count > 1 ? "last " : ""}${relativeTime(j.finished_at ?? j.created_at)})`}
          history={history.map((h) => h.line)}
        />
      ),
    });
  }
  const byTarget = new Map<string, Need[]>();
  for (const n of all) byTarget.set(n.target, [...(byTarget.get(n.target) ?? []), n]);
  const cards = [...byTarget.values()].map((rows) => {
    const [lead, ...rest] = [...rows].sort((a, b) => a.rank - b.rank || b.at - a.at) as [
      Need,
      ...Need[],
    ];
    return {
      key: lead.key,
      repo: lead.repo,
      at: Math.max(...rows.map((r) => r.at)),
      kinds: new Set(rows.map((r) => r.kind)),
      note: Boolean(lead.note) && rows.length === 1,
      node: lead.render(rest.flatMap((r) => (r.history ? [r.history] : []))),
    };
  });
  const visible = sortRows(
    cards.filter(
      (c) =>
        (filter.repo === "all" || c.repo === filter.repo) &&
        (filter.kind === "all" || c.kinds.has(filter.kind as NeedKind)),
    ),
    filter.sort,
  );
  if (["flight", "lately", "releases"].includes(filter.kind)) return null;
  const notes = visible.filter((c) => c.note);
  const older = visible.filter((c) => !c.note && c.at < Date.now() - OLD);
  const current = visible.filter((c) => !c.note && c.at >= Date.now() - OLD);
  const list = (cs: typeof visible) => cs.map((c) => <div key={c.key}>{c.node}</div>);
  return (
    <Section title="Needs you" count={visible.length}>
      {visible.length === 0 && (
        <Muted>{all.length ? "Nothing matches the filter." : "Nothing. fio is handling it."}</Muted>
      )}
      {list(current)}
      {notes.length > 0 && (
        <Folder label={`notes from jobs (${notes.length})`}>{list(notes)}</Folder>
      )}
      {older.length > 0 && (
        <Folder label={`older than 12 hours (${older.length})`}>{list(older)}</Folder>
      )}
    </Section>
  );
}

/** A group under Needs you that starts closed. */
function Folder({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="self-start text-xs text-muted hover:text-ink"
      >
        {open ? "Hide" : "Show"} {label}
      </button>
      {open && children}
    </div>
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
  onDiscuss: (context: ItemContext) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const answer = async (value: string) => {
    setSending(true);
    setError(null);
    try {
      await api.answer(job.id, item.id, value);
      onChange();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };
  const options = answerOptions(item);
  return (
    <Item
      repo={job.project}
      tags={job.tags}
      onDiscuss={() => onDiscuss(jobContext(job, item))}
      icon={<MessageCircle size={14} className="text-brand" />}
      title={item.text}
      detail={`${item.kind} from ${job.harness ?? job.kind}, ${relativeTime(job.finished_at ?? job.created_at)}`}
    >
      {options.map((o) => (
        <Button
          key={o.value}
          primary={o.recommended}
          wide={o.long}
          disabled={sending}
          onClick={() => void answer(o.value)}
        >
          {o.label}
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
      {error && (
        <p role="alert" className="basis-full text-xs text-bad">
          Request failed: {error}
        </p>
      )}
      {item.kind === "discuss" && (
        <Button onClick={() => onDiscuss(jobContext(job, item))}>Discuss</Button>
      )}
      <span className="ml-auto">
        <Button disabled={sending} onClick={() => void answer(DONE)}>
          Done
        </Button>
      </span>
    </Item>
  );
}

/** The answer recorded when the person clears an item without choosing anything. */
const DONE = "(done)";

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
  shown,
  onDiscuss,
}: {
  dashboard: Dashboard | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  shown: (repo: string) => boolean;
  onDiscuss: (context: ItemContext) => void;
}) {
  const active = (jobs?.jobs ?? []).filter((j) => j.status === "running" || j.status === "queued");
  const pulls = (dashboard?.repos ?? [])
    .flatMap((r) => r.pulls.map((p) => ({ repo: `${r.owner}/${r.name}`, pull: p })))
    .filter((p) => shown(p.repo) && !p.pull.release);
  const step = (repo: string, number: number): [string, "now" | "you" | "next" | "idle"] => {
    const job = active.find((j) => j.project === repo && Number(j.input.number) === number);
    if (job) {
      const verb = STEP_NOW[String(job.input.action)] ?? job.kind;
      return job.status === "running" ? [verb, "now"] : [`queued: ${verb}`, "next"];
    }
    const c = watch?.last?.candidates.find(
      (x) => x.repo === repo && x.number === number && x.action !== "implement_issue",
    );
    if (!c) return ["waiting", "idle"];
    if (c.verdict === "ask") return [`${STEP_NEXT[c.action] ?? c.action}, waiting for you`, "you"];
    if (c.verdict === "skip") return [`held: ${c.reason}`, "idle"];
    return [STEP_NEXT[c.action] ?? c.action, "next"];
  };
  const pullJobs = new Set(pulls.map((p) => `${p.repo}#${p.pull.number}`));
  const otherJobs = active.filter(
    (j) => shown(j.project) && !pullJobs.has(`${j.project}#${Number(j.input.number)}`),
  );
  return (
    <Section title="In flight" count={pulls.length + otherJobs.length}>
      {pulls.length + otherJobs.length === 0 && <Muted>Nothing open.</Muted>}
      {pulls.map(({ repo, pull }) => {
        const [label, kind] = step(repo, pull.number);
        return (
          <div key={`${repo}#${pull.number}`} className="flex items-center gap-2 text-sm">
            <ChatAbout onClick={() => onDiscuss(pullContext(repo, pull, label))}>
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${kind === "now" ? "animate-pulse bg-wait" : kind === "you" ? "bg-brand" : kind === "next" ? "bg-accent" : "bg-line"}`}
              />
            </ChatAbout>
            <RepoTag repo={repo} />
            <TagChips tags={pull.tags} />
            <RefLink
              to={{ repo, number: pull.number, url: pull.url }}
              className="min-w-0 truncate hover:underline"
            >
              <span className="text-muted">#{pull.number}</span> {pull.title}
            </RefLink>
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
          <ChatAbout onClick={() => onDiscuss(jobContext(j))}>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${j.status === "running" ? "animate-pulse bg-wait" : "bg-line"}`}
            />
          </ChatAbout>
          <RepoTag repo={j.project} />
          <TagChips tags={j.tags} />
          <span className="min-w-0 truncate">
            <span className="font-mono text-xs">{j.harness ?? j.kind}</span>{" "}
            <Linked text={jobLabel(j)} repo={j.project} />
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
  shown,
  onDiscuss,
  sort,
}: {
  jobs: JobsView | null;
  actions: ActionView[];
  since: number;
  shown: (repo: string) => boolean;
  onDiscuss: (context: ItemContext) => void;
  sort: Sort;
}) {
  // A visit under an hour ago (a reload) would show nothing; show the last day then.
  const recent = Date.now() - lastVisit < 3600_000;
  const since = recent ? Date.now() - DAY : lastVisit;
  const rows = sortRows(
    [
      ...actions
        .filter((a) => a.status === "done" && (a.resolved_at ?? 0) > since)
        .map((a) => ({
          key: a.id,
          repo: String(a.input.repo ?? "fio"),
          at: a.resolved_at ?? a.created_at,
          icon:
            a.kind === "merge_pr" ? (
              <GitMerge size={14} className="shrink-0 text-ok" />
            ) : (
              <Check size={14} className="shrink-0 text-ok" />
            ),
          tags: a.tags,
          context: actionContext(a),
          text: a.summary.replace(/ [\w.-]+\/[\w.-]+#/, " #"),
        })),
      ...(jobs?.jobs ?? [])
        .filter((j) => j.status === "done" && (j.finished_at ?? 0) > since)
        .map((j) => ({
          key: j.id,
          repo: j.project,
          at: j.finished_at ?? j.created_at,
          icon: <Check size={14} className="shrink-0 text-muted" />,
          tags: j.tags,
          context: jobContext(j),
          text: `${j.harness ?? j.kind}: ${firstLine(j.result?.done ?? "")}`,
        })),
    ].filter((r) => shown(r.repo)),
    sort,
  );
  return (
    <Section title={recent ? "Last day" : "Since you were here"} count={rows.length}>
      {rows.length === 0 && <Muted>Nothing new.</Muted>}
      {rows.map((r) => (
        <div key={r.key} className="flex items-center gap-2 text-sm">
          <ChatAbout onClick={() => onDiscuss(r.context)}>{r.icon}</ChatAbout>
          <RepoTag repo={r.repo} />
          <TagChips tags={r.tags} />
          <span className="min-w-0 truncate">
            <Linked text={r.text} repo={r.repo} />
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted">{relativeTime(r.at)}</span>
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
        {open
          ? "Hide details"
          : "Details: environment, context, connectors, outputs, records, watch log, jobs"}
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
  repo,
  tags,
  icon,
  title,
  detail,
  history,
  children,
  onDiscuss,
}: {
  repo: string;
  tags?: string[];
  icon: ReactNode;
  title: ReactNode;
  detail: string;
  /** Failures on the same target, one line each under the detail. */
  history?: string[];
  children?: ReactNode;
  onDiscuss?: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-card px-3 py-2">
      <div className="flex items-start gap-2 text-sm">
        {onDiscuss ? (
          <ChatAbout onClick={onDiscuss}>{icon}</ChatAbout>
        ) : (
          <span className="mt-0.5 shrink-0">{icon}</span>
        )}
        <RepoTag repo={repo} />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {typeof title === "string" ? <Linked text={title} repo={repo} /> : title}
        </span>
      </div>
      <p className="line-clamp-2 pl-6 text-xs text-muted [overflow-wrap:anywhere]" title={detail}>
        <Linked text={detail} repo={repo} />
      </p>
      {history?.map((h) => (
        <p
          key={h}
          className="line-clamp-2 pl-6 text-xs text-bad [overflow-wrap:anywhere]"
          title={h}
        >
          <Linked text={h} repo={repo} />
        </p>
      ))}
      <TagChips tags={tags} />
      {children && <div className="flex flex-wrap items-center gap-1.5 pl-6">{children}</div>}
    </div>
  );
}

function Button({
  children,
  onClick,
  primary,
  wide,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  primary?: boolean;
  /** Takes the full row on a phone. */
  wide?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded-full px-3 py-1 text-xs disabled:opacity-50 ${primary ? "bg-accent text-white" : "border border-line bg-paper"}${wide ? " max-md:basis-full" : ""}`}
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
