import { AlertTriangle, ArrowUp, Check, CircleDot, GitMerge, MessageCircle } from "lucide-react";
import {
  type CSSProperties,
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
import { proposalGuidance } from "../../shared/proposals.ts";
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
import { DependencyUpdates, dependencyGroups } from "./DependencyUpdates.tsx";
import { ActivityPanels, EnvironmentPanels, formatTokens, Repos, relativeTime } from "./Panels.tsx";
import { PauseBanner } from "./PauseControl.tsx";
import { ProposalDetails } from "./ProposalDetails.tsx";
import { RefLink, Refs, seedRefs } from "./Refs.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";
import { Research } from "./Research.tsx";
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
  seedRefs(dashboard);
  const cards = needCards(buildNeeds(jobs, watch, actions));
  const shown = (repo: string) => filter.repo === "all" || repo === filter.repo;
  return (
    <TagNavigation value={{ selected, select }}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4">
        <PauseBanner pause={status?.pause} onChange={onChange} />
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
          counts={needCounts(cards, filter.repo)}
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
            <NeedsYou cards={cards} filter={filter} onChange={onChange} onDiscuss={onDiscuss} />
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
                              <a
                                href={p.url}
                                target="_blank"
                                rel="noreferrer"
                                className="hover:underline"
                              >
                                #{p.number} {p.title}
                              </a>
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
            {(filter.kind === "all" || filter.kind === "research") && (
              <Research
                jobs={jobs}
                repos={repos}
                project={filter.repo === "all" ? undefined : filter.repo}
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
  ["research", "Research"],
] as const;
type Kind = (typeof KINDS)[number][0];
type Sort = "newest" | "oldest" | "repo";
type Filter = { repo: string; kind: Kind; sort: Sort };

/** Kinds that are Needs you cards; their chips carry a count and hide at zero. */
const NEED_KINDS = new Set<Kind>(["writes", "questions", "failures", "proposals"]);

const ROW =
  "no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 md:mx-0 md:flex-wrap md:overflow-visible md:px-0";

/**
 * Repo and kind filters, and the sort. It stays at the top while the page scrolls; on a phone
 * each group is one row that scrolls sideways. Kind chips count the cards they would show.
 */
function FilterBar({
  repos,
  filter,
  counts,
  onChange,
  tagKinds,
  tagKind,
  onTagKind,
}: {
  repos: string[];
  filter: Filter;
  counts: Partial<Record<Kind, number>>;
  onChange: (f: Filter) => void;
  tagKinds?: string[];
  tagKind: string;
  onTagKind: (kind: string) => void;
}) {
  const kinds = KINDS.filter(
    ([k]) => !NEED_KINDS.has(k) || (counts[k] ?? 0) > 0 || filter.kind === k,
  );
  return (
    <div className="sticky top-0 z-10 -mx-4 -my-2 flex flex-col gap-2 bg-paper/95 px-4 py-2 backdrop-blur">
      <div className={ROW}>
        <Chip on={filter.repo === "all"} onClick={() => onChange({ ...filter, repo: "all" })}>
          All repos
        </Chip>
        {repos.map((r) => (
          <Chip key={r} on={filter.repo === r} onClick={() => onChange({ ...filter, repo: r })}>
            {filter.repo === r ? (r.split("/")[1] ?? r) : <RepoTag repo={r} bare />}
          </Chip>
        ))}
      </div>
      <div className={ROW}>
        {tagKinds
          ? ["all", ...tagKinds].map((kind) => (
              <Chip key={kind} on={tagKind === kind} onClick={() => onTagKind(kind)}>
                {kind === "all" ? "All kinds" : kind}
              </Chip>
            ))
          : kinds.map(([k, label]) => (
              <Chip key={k} on={filter.kind === k} onClick={() => onChange({ ...filter, kind: k })}>
                {label}
                {NEED_KINDS.has(k) && counts[k] ? (
                  <span className="ml-1 tabular-nums opacity-70">{counts[k]}</span>
                ) : null}
              </Chip>
            ))}
        {!tagKinds && (
          <select
            value={filter.sort}
            onChange={(e) => onChange({ ...filter, sort: e.target.value as Sort })}
            aria-label="Sort"
            className="ml-auto shrink-0 rounded-full border border-line bg-paper px-2 py-1 text-xs pointer-coarse:min-h-9 pointer-coarse:text-sm"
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
      className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs pointer-coarse:min-h-9 pointer-coarse:px-3 pointer-coarse:text-sm ${on ? "bg-accent text-white" : "border border-line bg-paper text-muted hover:text-ink"}`}
    >
      {children}
    </button>
  );
}

/** A repo's short name in a color derived from its full name, so mixed lists group by eye. */
export function RepoTag({
  repo,
  bare,
  className = "",
}: {
  repo: string;
  bare?: boolean;
  className?: string;
}) {
  const name = repo.split("/")[1] ?? repo;
  const style = repoColors(repo) as CSSProperties;
  if (bare)
    return (
      <span className="repo-tag-text" style={style}>
        {name}
      </span>
    );
  return (
    <span
      title={repo}
      className={`repo-tag inline-block shrink-0 rounded-md px-1.5 text-xs font-medium leading-5 ${className}`}
      style={style}
    >
      {name}
    </span>
  );
}

/**
 * The repo's hue at the lightness that reads at 4.5:1 on its chip, for light and dark themes. The
 * chip background is the color itself at 12% (light) or 16% (dark) over the card, so the contrast
 * is measured against that blend. Light mode uses the darker paper background to cover chips
 * outside cards too. Yellows and greens need a darker shade than blues.
 */
export function repoColors(repo: string): Record<"--tag" | "--tag-dark", string> {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const light = [...Array(40).keys()]
    .map((i) => 48 - i)
    .find((l) => chipContrast(h, l, [0xf7, 0xf7, 0xf5], 0.12) >= 4.6);
  const dark = [...Array(40).keys()]
    .map((i) => 58 + i)
    .find((l) => chipContrast(h, l, [0x1c, 0x1d, 0x21], 0.16) >= 4.6);
  return { "--tag": `hsl(${h} 65% ${light ?? 25}%)`, "--tag-dark": `hsl(${h} 65% ${dark ?? 80}%)` };
}

/** Contrast of a tag color against the card with that color mixed in at `alpha`. */
export function chipContrast(
  h: number,
  l: number,
  card: [number, number, number],
  alpha: number,
): number {
  const fg = hslToRgb(h, 0.65, l / 100);
  const bg = fg.map((c, i) => c * alpha + (card[i] as number) * (1 - alpha)) as [
    number,
    number,
    number,
  ];
  const [a, b] = [luminance(...fg), luminance(...bg)].sort((x, y) => y - x) as [number, number];
  return (a + 0.05) / (b + 0.05);
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function luminance(r: number, g: number, b: number): number {
  const c = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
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
      title={<Lead text={shortSummary(a.summary)} repo={repo} />}
      detail={
        failed
          ? `${writeNoun(a.kind)} failed${times(failures)} ${relativeTime(a.resolved_at ?? a.created_at)}: ${errorMessage(a.error)}`
          : `write waiting for confirmation, ${relativeTime(a.created_at)}`
      }
      history={history?.map((h) => h.line)}
    >
      {body && !failed && (
        <p className="basis-full whitespace-pre-wrap text-xs text-muted">{body}</p>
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
            end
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
          <Button
            disabled={busy}
            end
            onClick={() => void run(a.id, () => api.action(a.id, "dismiss"))}
          >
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
  render: (history: History[], ui: NeedUi) => ReactNode;
};

const OLD = 12 * 3600_000;

/** What a card needs from Needs you to act: the busy row, request errors, and callbacks. */
type NeedUi = {
  busy: string | null;
  errors: Record<string, string>;
  run: (key: string, f: () => Promise<unknown>) => Promise<void>;
  onChange: () => void;
  onDiscuss: (context: ItemContext) => void;
};

/** A card in Needs you: the rows about one target, led by the thing to decide. */
type NeedCard = {
  key: string;
  repo: string;
  at: number;
  kinds: Set<NeedKind>;
  note: boolean;
  render: (ui: NeedUi) => ReactNode;
};

/** Every row waiting on the person, before rows about the same target share a card. */
function buildNeeds(jobs: JobsView | null, watch: WatchView | null, actions: ActionView[]): Need[] {
  const target = (repo: string, n: unknown, fallback: string) =>
    n === undefined || n === null || n === "" ? fallback : `${repo}#${String(n)}`;
  const all: Need[] = [];
  const groups = dependencyGroups(watch?.work ?? []);
  const grouped = new Set(groups.flatMap((g) => g.work.map((w) => w.id)));
  for (const group of groups)
    all.push({
      key: group.key,
      target: group.key,
      repo: group.repo,
      at: Math.max(...group.work.map((w) => w.updated_at)),
      kind: "proposals",
      rank: 0,
      render: (_history, ui) => (
        <DependencyUpdates
          group={group}
          busy={ui.busy === group.key}
          error={ui.errors[group.key]}
          onMerge={(id) => void ui.run(group.key, () => api.work(id, "approve"))}
          onMergeAll={() =>
            void ui.run(group.key, () => api.mergeDependencies(group.ready.map((w) => w.id)))
          }
        />
      ),
    });
  for (const w of (watch?.work ?? []).filter(
    (x) => x.status === "proposed" && !grouped.has(x.id),
  )) {
    all.push({
      key: w.id,
      target: target(w.repo, w.number, w.id),
      repo: w.repo,
      at: w.updated_at,
      kind: "proposals",
      rank: 0,
      render: (history, ui) => (
        <Item
          repo={w.repo}
          tags={w.tags}
          onDiscuss={() => ui.onDiscuss(withHistory(proposalContext(w), history))}
          icon={<CircleDot size={14} className="text-accent" />}
          title={
            <>
              <span className="font-semibold">{ACTION_VERB[w.action] ?? w.action}</span>{" "}
              <RefLink repo={w.repo} number={w.number}>
                #{w.number}
              </RefLink>{" "}
              <span className="text-ink/80">{w.title}</span>
            </>
          }
          detail={`${w.context?.waiting ?? proposalGuidance(w.action, w.rule, w.reason).waiting}${w.error ? `; last attempt: ${errorMessage(w.error)}` : ""}`}
          history={history.map((h) => h.line)}
        >
          <ProposalDetails work={w} />
          {w.release && (
            <ReleaseDetails release={w.release} repo={w.repo} check={w.release_check} />
          )}
          {ui.errors[w.id] && (
            <p role="alert" className="basis-full text-xs text-bad">
              Request failed: {ui.errors[w.id]}
            </p>
          )}
          <Button
            primary={w.context?.recommendation?.choice === "approve"}
            disabled={
              ui.busy === w.id || Boolean(w.action === "merge_pr" && w.release?.pending.length)
            }
            onClick={() => void ui.run(w.id, () => api.work(w.id, "approve"))}
          >
            {w.dependency && w.action === "merge_pr" ? "Merge" : "Approve"}
          </Button>
          <Button
            disabled={ui.busy === w.id}
            end
            onClick={() => void ui.run(w.id, () => api.work(w.id, "dismiss"))}
          >
            Dismiss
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
      render: (history, ui) => (
        <WriteCard
          action={a}
          busy={ui.busy === a.id}
          error={ui.errors[a.id]}
          run={ui.run}
          onDiscuss={ui.onDiscuss}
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
        render: (_history, ui) => (
          <AttentionRow job={j} item={item} onChange={ui.onChange} onDiscuss={ui.onDiscuss} />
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
      render: (history, ui) => (
        <WriteCard
          action={a}
          busy={ui.busy === a.id}
          error={ui.errors[a.id]}
          run={ui.run}
          onDiscuss={ui.onDiscuss}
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
      render: (history, ui) => (
        <Item
          repo={j.project}
          tags={j.tags}
          onDiscuss={() => ui.onDiscuss(withHistory(jobContext(j), history))}
          icon={<AlertTriangle size={14} className="text-bad" />}
          title={
            <span className="font-semibold">
              {j.kind} failed{g.count > 1 ? ` ${g.count} times` : ""}
            </span>
          }
          detail={`${errorMessage(j.error)} (${j.id.slice(0, 8)}, ${g.count > 1 ? "last " : ""}${relativeTime(j.finished_at ?? j.created_at)})`}
          history={history.map((h) => h.line)}
        />
      ),
    });
  }
  return all;
}

/**
 * Rows about the same issue or PR as one card, led by the thing to decide (lowest rank), with
 * the others' failures as lines under it.
 */
function needCards(needs: Need[]): NeedCard[] {
  const byTarget = new Map<string, Need[]>();
  for (const n of needs) byTarget.set(n.target, [...(byTarget.get(n.target) ?? []), n]);
  return [...byTarget.values()].map((rows) => {
    const [lead, ...rest] = [...rows].sort((a, b) => a.rank - b.rank || b.at - a.at) as [
      Need,
      ...Need[],
    ];
    const history = rest.flatMap((r) => (r.history ? [r.history] : []));
    return {
      key: lead.key,
      repo: lead.repo,
      at: Math.max(...rows.map((r) => r.at)),
      kinds: new Set(rows.map((r) => r.kind)),
      note: Boolean(lead.note) && rows.length === 1,
      render: (ui) => lead.render(history, ui),
    };
  });
}

/** How many cards each kind filter would show, within the repo filter. */
function needCounts(cards: NeedCard[], repo: string): Partial<Record<Kind, number>> {
  const out: Partial<Record<Kind, number>> = {};
  for (const c of cards) {
    if (repo !== "all" && c.repo !== repo) continue;
    for (const k of c.kinds) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Everything waiting on the person, answerable in place, filtered and sorted. Rows about the
 * same issue or PR share one card led by the thing to decide, with failures as lines under it.
 * Notes from jobs and anything older than twelve hours fold away under the current items.
 */
function NeedsYou({
  cards,
  filter,
  onChange,
  onDiscuss,
}: {
  cards: NeedCard[];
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
  const ui: NeedUi = { busy, errors, run, onChange, onDiscuss };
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
  const list = (cs: NeedCard[]) => cs.map((c) => <div key={c.key}>{c.render(ui)}</div>);
  return (
    <Section title="Needs you" count={visible.length}>
      {visible.length === 0 && (
        <Muted>
          {cards.length ? "Nothing matches the filter." : "Nothing. fio is handling it."}
        </Muted>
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
      title={<Refs text={item.text} repo={job.project} />}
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
          className="flex min-w-0 basis-full gap-1.5 md:basis-auto md:flex-1"
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Answer"
            aria-label="Answer"
            className="min-w-0 flex-1 rounded-lg border border-line bg-paper px-2 py-1 text-base md:text-sm"
          />
          <button
            type="submit"
            aria-label="Send answer"
            disabled={sending || !text.trim()}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white disabled:opacity-40 pointer-coarse:h-10 pointer-coarse:w-10"
          >
            <ArrowUp size={14} />
          </button>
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
      <Button disabled={sending} end onClick={() => void answer(DONE)}>
        Done
      </Button>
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

/** Which watch pass queued a job, as a suffix: ", by timer" or ", after job abc12345". */
const passOf = (j: { input: Record<string, unknown> }) => {
  const pass = typeof j.input.pass === "string" ? j.input.pass : "";
  return !pass ? "" : pass.startsWith("after") ? `, ${pass}` : `, by ${pass}`;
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
      const verb = `${STEP_NOW[String(job.input.action)] ?? job.kind}${passOf(job)}`;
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
            <a
              href={pull.url}
              target="_blank"
              rel="noreferrer"
              className="min-w-0 truncate hover:underline"
            >
              <span className="text-muted">#{pull.number}</span> {pull.title}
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
          <ChatAbout onClick={() => onDiscuss(jobContext(j))}>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${j.status === "running" ? "animate-pulse bg-wait" : "bg-line"}`}
            />
          </ChatAbout>
          <RepoTag repo={j.project} />
          <TagChips tags={j.tags} />
          <span className="min-w-0 truncate">
            <span className="font-mono text-xs">{j.harness ?? j.kind}</span> {jobLabel(j)}
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted">
            {j.status} {relativeTime(j.claimed_at ?? j.created_at)}
            {passOf(j)}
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
            <Refs text={r.text} repo={r.repo} />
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

export function Section({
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
      <h2 className="mt-1 flex items-baseline gap-2 text-base font-semibold">
        {title}
        {count ? <span className="text-sm font-normal text-muted">{count}</span> : null}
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
      <div className="flex items-start gap-2 text-[15px] md:text-sm">
        {onDiscuss ? (
          <ChatAbout onClick={onDiscuss}>{icon}</ChatAbout>
        ) : (
          <span className="mt-0.5 shrink-0">{icon}</span>
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <RepoTag repo={repo} className="mr-1.5" />
          {title}
        </span>
      </div>
      <p
        className="line-clamp-2 pl-6 text-[13px] text-muted [overflow-wrap:anywhere] md:text-xs"
        title={detail}
      >
        <Refs text={detail} repo={repo} />
      </p>
      {history?.map((h) => (
        <p
          key={h}
          className="line-clamp-2 pl-6 text-[13px] text-bad [overflow-wrap:anywhere] md:text-xs"
          title={h}
        >
          <Refs text={h} repo={repo} />
        </p>
      ))}
      <TagChips tags={tags} />
      {children && (
        <div className="flex flex-wrap items-center gap-1.5 pl-6 pointer-coarse:gap-2">
          {children}
        </div>
      )}
    </div>
  );
}

export function Button({
  children,
  onClick,
  primary,
  wide,
  end,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  primary?: boolean;
  /** Takes the full row on a phone. */
  wide?: boolean;
  /** A way out (Not now, Dismiss, Done): pushed to the far end, away from the action. */
  end?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center justify-center rounded-full px-3 py-1 text-xs disabled:opacity-50 pointer-coarse:min-h-10 pointer-coarse:px-4 pointer-coarse:text-sm ${end ? "ml-auto" : ""} ${primary ? "bg-accent text-white" : "border border-line bg-paper"}${wide ? " max-md:basis-full" : ""}`}
    >
      {children}
    </button>
  );
}

/**
 * A write's summary with its action in bold ("Merge" in "Merge #399: ..."), so cards of
 * different kinds are told apart at a glance, as proposals are by their verb.
 */
function Lead({ text, repo }: { text: string; repo: string }) {
  const m = text.match(/^(.+?)(?=( #\d|: |$))/);
  const head = m?.[1] ?? text;
  return (
    <>
      <span className="font-semibold">{head}</span>
      <Refs text={text.slice(head.length)} repo={repo} />
    </>
  );
}

/** "Merge joshrotenberg/adrs#399: ..." as "Merge #399: ...", since the repo chip says which. */
function shortSummary(summary: string): string {
  return summary.replace(/ [\w.-]+\/[\w.-]+#/, " #");
}

export function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

function firstLine(s: string | null | undefined): string {
  const line = (s ?? "").trim().split("\n")[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}...` : line;
}

function jobLabel(j: Job): string {
  const items = j.input.items as { action: string; number: number }[] | undefined;
  if (j.kind === "lane" && items?.length)
    return `lane: ${items.map((i) => `${STEP_NOW[i.action] ?? i.action} #${i.number}`).join(", ")}`;
  const verb = STEP_NOW[String(j.input.action)];
  const n = j.input.number;
  if (verb && n) return `${verb} #${n}`;
  const text = String(j.input.prompt ?? j.input.command ?? "");
  return firstLine(text).slice(0, 60);
}
