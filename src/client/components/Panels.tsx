import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { Change, Changes } from "../../shared/changes.ts";
import type { Outputs } from "../../shared/outputs.ts";
import type { Build, Dashboard, ItemContext, RepoStatus, Status } from "../../shared/schema.ts";
import type { JobsView, WatchView } from "../lib/api.ts";
import { pullContext, repoContext } from "../lib/discussion.ts";
import { ChatAbout } from "./ChatAbout.tsx";
import { JobsPanel } from "./JobsPanel.tsx";
import { RecordsPanel } from "./RecordsPanel.tsx";
import { RefLink } from "./Refs.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";
import { TagChips } from "./Tags.tsx";
import { WatchPanel } from "./WatchPanel.tsx";

/** Facts about the running environment and conversation. */
export function EnvironmentPanels({ status }: { status: Status | null }) {
  return (
    <>
      <Panel title="Environment">
        {status ? (
          <Rows
            rows={[
              ["Capo", `${status.capo.provider} / ${status.capo.model}`],
              ["Tools", status.capo.tools ? "GitHub, read-only" : "none on this transport"],
              [
                "GitHub",
                status.github.login ?? (status.github.configured ? "token set" : "not configured"),
              ],
              ["Repos", String(status.repos.length)],
              ...buildRows(status.build),
            ]}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
      <Panel title="Connectors">
        {status ? <ConnectorsPanel status={status} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Context">
        {status ? (
          <Rows
            rows={[
              ["Messages", String(status.messages)],
              ["Tokens", `about ${formatTokens(status.context_tokens)}`],
              [
                "Summarized",
                status.summarized ? `up to message ${status.summarized}` : "nothing yet",
              ],
              ["Records", String(status.records)],
              [
                "Providers",
                status.providers
                  .filter((p) => p.configured)
                  .map((p) => p.id)
                  .join(", "),
              ],
            ]}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
    </>
  );
}

/** Repository activity and worker results, modeled on the Claude Code sidebar. */
export function ActivityPanels({
  status,
  dashboard,
  changes,
  outputs,
  jobs,
  watch,
  onRefresh,
  refreshing,
}: {
  status: Status | null;
  dashboard: Dashboard | null;
  changes: Changes | null;
  outputs?: Outputs | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  return (
    <>
      <Panel
        title="Repos"
        action={
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh repos"
            className="rounded p-1 text-muted hover:text-ink"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
          </button>
        }
      >
        {dashboard ? <Repos dashboard={dashboard} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Records">
        {status ? <RecordsPanel total={status.records} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Outputs">
        {outputs ? <OutputsPanel view={outputs} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel
        title="Changes"
        action={
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh changes"
            className="rounded p-1 text-muted hover:text-ink"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
          </button>
        }
      >
        {changes ? <ChangesPanel view={changes} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Watch">
        {watch ? <WatchPanel view={watch} onChange={onRefresh} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Jobs">
        {jobs ? (
          <JobsPanel
            jobs={jobs.jobs}
            workers={jobs.workers}
            usage={jobs.usage}
            sprites={jobs.sprites}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
    </>
  );
}

export function ConnectorsPanel({ status }: { status: Status }) {
  const github = status.github;
  return (
    <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <div>
        <h3 className="font-medium">GitHub</h3>
        <p>{github.configured ? "Token configured" : "Not configured"}</p>
        <p className="text-muted">Login: {github.login ?? "unknown"}</p>
        <p className="text-muted">
          Scopes:{" "}
          {github.scopes == null ? "not reported" : github.scopes.join(", ") || "none reported"}
        </p>
        {github.error && <p className="text-bad">Last error: {github.error}</p>}
      </div>
      {status.providers.map((p) => (
        <div key={p.id}>
          <h3 className="font-medium">{p.id}</h3>
          <p>
            {p.configured ? "Configured" : "Not configured"}
            {p.model ? ` / ${p.model}` : ""}
          </p>
          <p className="text-muted">
            Last call: {p.last_call_at == null ? "none observed" : relativeTime(p.last_call_at)}
          </p>
          <p className="text-muted">
            Last latency: {p.last_latency_ms == null ? "not measured" : `${p.last_latency_ms} ms`}
          </p>
          <p className={p.last_error ? "text-bad" : "text-muted"}>
            Last error: {p.last_error ?? "none recorded"}
          </p>
        </div>
      ))}
    </div>
  );
}

export function OutputsPanel({ view }: { view: Outputs }) {
  return (
    <div className="space-y-2 text-sm">
      {view.error && <p className="text-bad [overflow-wrap:anywhere]">{view.error}</p>}
      {!view.outputs.length && !view.error && <Muted>No outputs yet</Muted>}
      {view.outputs.map((file) => (
        <div key={file.path} className="min-w-0">
          <a
            href={file.download_url}
            download
            className="text-brand hover:underline [overflow-wrap:anywhere]"
          >
            {file.path}
          </a>
          <p className="text-xs text-muted">
            {file.bytes.toLocaleString()} bytes · {relativeTime(file.updated_at)}
          </p>
        </div>
      ))}
    </div>
  );
}

export function ChangesPanel({ view }: { view: Changes }) {
  const groups: [Change["state"], string][] = [
    ["draft", "Draft"],
    ["open", "Open"],
    ["merged", "Merged"],
    ["closed", "Closed"],
    ["committed", "Commits"],
  ];
  return (
    <div className="flex flex-col gap-2">
      {view.error && <p className="text-xs text-wait">Refresh unavailable: {view.error}</p>}
      {!view.changes.length && <Muted>No changes referenced yet</Muted>}
      {[...new Set(view.changes.filter((c) => c.release).map((c) => c.repo))].map((repo) => (
        <div key={repo} className="space-y-2">
          <h3 className="text-xs font-medium text-muted">Releases · {repo}</h3>
          {view.changes
            .filter((c) => c.release && c.repo === repo)
            .map((c) => (
              <div key={c.ref}>
                {c.number === null ? (
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs hover:underline"
                  >
                    {repo}@{c.ref.slice(0, 7)} {c.title} · {c.state} · {CHECK_LABELS[c.checks]}
                  </a>
                ) : (
                  <RefLink
                    to={{ repo, number: c.number, url: c.url }}
                    className="text-xs hover:underline"
                  >
                    {repo}#{c.number} {c.title} · {c.state} · {CHECK_LABELS[c.checks]}
                  </RefLink>
                )}
                {c.release && <ReleaseDetails release={c.release} repo={repo} />}
              </div>
            ))}
        </div>
      ))}
      {view.changes.some((c) => c.state === "unknown") && (
        <p className="text-xs text-muted">
          Unresolved references · {view.changes.filter((c) => c.state === "unknown").length}
          {" · Retried on refresh"}
        </p>
      )}
      {groups.map(([state, label]) => {
        const changes = view.changes.filter((c) => c.state === state && !c.release);
        if (!changes.length) return null;
        return (
          <div key={state} className="flex flex-col gap-1">
            <h3 className="text-xs font-medium text-muted">
              {label} · {changes.length}
            </h3>
            {changes.map((c) => {
              const className = "flex items-start gap-2 text-xs hover:underline";
              const key = `${c.repo}/${c.kind}/${c.ref}`;
              const body = (
                <>
                  <span className="pt-1">
                    <CheckDot state={c.state === "unknown" ? "unknown" : c.checks} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{c.title}</span>
                    <span className="block truncate text-muted">
                      {c.repo}
                      {c.kind === "pull" ? `#${c.number}` : `@${c.ref.slice(0, 7)}`} ·{" "}
                      {c.created_by}
                    </span>
                    <span className="text-muted">
                      {c.state === "unknown" ? "checks unknown" : CHECK_LABELS[c.checks]}
                      {c.updated_at && ` · ${relativeTime(Date.parse(c.updated_at))}`}
                    </span>
                  </span>
                </>
              );
              return c.kind === "pull" && c.number !== null ? (
                <RefLink
                  key={key}
                  to={{ repo: c.repo, number: c.number, url: c.url }}
                  className={className}
                >
                  {body}
                </RefLink>
              ) : (
                <a key={key} href={c.url} target="_blank" rel="noreferrer" className={className}>
                  {body}
                </a>
              );
            })}
          </div>
        );
      })}
      <p className="text-xs text-muted">Fetched {relativeTime(view.fetched_at)}</p>
    </div>
  );
}

export function Repos({
  dashboard,
  onDiscuss,
}: {
  dashboard: Dashboard;
  onDiscuss?: (context: ItemContext) => void;
}) {
  if (dashboard.error && !dashboard.repos.length) return <Muted>{dashboard.error}</Muted>;
  return (
    <div className="flex flex-col gap-2">
      {dashboard.error && <p className="text-xs text-wait">Stale: {dashboard.error}</p>}
      {dashboard.repos.map((r) => (
        <Repo key={`${r.owner}/${r.name}`} repo={r} onDiscuss={onDiscuss} />
      ))}
      <p className="text-xs text-muted">Fetched {relativeTime(dashboard.fetched_at)}</p>
    </div>
  );
}

function Repo({
  repo,
  onDiscuss,
}: {
  repo: RepoStatus;
  onDiscuss?: (context: ItemContext) => void;
}) {
  const [open, setOpen] = useState(true);
  const icon = open ? <ChevronDown size={14} /> : <ChevronRight size={14} />;
  return (
    <div>
      <div className="flex w-full items-center gap-1 text-left text-sm">
        {onDiscuss && <ChatAbout onClick={() => onDiscuss(repoContext(repo))}>{icon}</ChatAbout>}
        <a href={repo.url} target="_blank" rel="noreferrer" className="font-medium hover:underline">
          {repo.name}
        </a>
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-label={`Toggle ${repo.name} details`}
          aria-expanded={open}
          className="ml-auto flex items-center gap-1 rounded-md text-xs text-muted hover:text-ink"
        >
          {!onDiscuss && icon}
          {repo.pulls.length} PR{repo.pulls.length === 1 ? "" : "s"} · {repo.open_issues} issue
          {repo.open_issues === 1 ? "" : "s"}
        </button>
      </div>
      {open && (
        <div className="ml-4 flex flex-col gap-1 py-1">
          {repo.pulls.length === 0 && <Muted>No open pull requests</Muted>}
          {repo.pulls.some((p) => p.release) && (
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-muted">Releases</h3>
              {repo.pulls
                .filter((p) => p.release)
                .map((p) => (
                  <div key={p.number}>
                    <div className="flex items-center gap-2 text-xs">
                      {onDiscuss && (
                        <ChatAbout
                          onClick={() => onDiscuss(pullContext(`${repo.owner}/${repo.name}`, p))}
                        >
                          <CheckDot state={p.checks} />
                        </ChatAbout>
                      )}
                      <RefLink
                        to={{ repo: `${repo.owner}/${repo.name}`, number: p.number, url: p.url }}
                        className="hover:underline"
                      >
                        #{p.number} {p.title}
                      </RefLink>
                    </div>
                    <TagChips tags={p.tags} />
                    {p.release && (
                      <ReleaseDetails release={p.release} repo={`${repo.owner}/${repo.name}`} />
                    )}
                  </div>
                ))}
            </div>
          )}
          {repo.pulls
            .filter((p) => !p.release)
            .map((p) => (
              <div key={p.number} className="flex items-center gap-2 text-xs">
                {onDiscuss ? (
                  <ChatAbout
                    onClick={() => onDiscuss(pullContext(`${repo.owner}/${repo.name}`, p))}
                  >
                    <CheckDot state={p.checks} />
                  </ChatAbout>
                ) : (
                  <CheckDot state={p.checks} />
                )}
                <RefLink
                  to={{ repo: `${repo.owner}/${repo.name}`, number: p.number, url: p.url }}
                  className="min-w-0 truncate hover:underline"
                >
                  <span className="truncate">
                    #{p.number} {p.title}
                  </span>
                </RefLink>
                <TagChips tags={p.tags} />
                {p.draft && <span className="ml-auto shrink-0 text-muted">draft</span>}
              </div>
            ))}
          <span className="text-xs text-muted">
            {repo.default_branch} · pushed {relativeTime(Date.parse(repo.pushed_at))}
          </span>
        </div>
      )}
    </div>
  );
}

const CHECK_LABELS = {
  success: "checks passed",
  failure: "checks failed",
  pending: "checks running",
  none: "no checks",
  unknown: "checks unknown",
};

function CheckDot({ state }: { state: RepoStatus["pulls"][number]["checks"] | "unknown" }) {
  const color = {
    success: "bg-ok",
    failure: "bg-bad",
    pending: "bg-wait",
    none: "bg-line",
    unknown: "bg-line",
  }[state];
  const label = CHECK_LABELS[state];
  return (
    <span
      role="img"
      title={label}
      aria-label={label}
      className={`h-2 w-2 shrink-0 rounded-full ${color}`}
    />
  );
}

export function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="rounded-xl border border-line bg-card">
      <header className="flex items-center gap-1 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex flex-1 items-center gap-1 text-left text-sm font-semibold"
        >
          {title}
          {open ? (
            <ChevronDown size={14} className="text-muted" />
          ) : (
            <ChevronRight size={14} className="text-muted" />
          )}
        </button>
        {action}
      </header>
      {open && <div className="border-t border-line px-3 py-2">{children}</div>}
    </section>
  );
}

export function commitUrl(b: Pick<Build, "repo">, sha: string): string {
  return `https://github.com/${b.repo}/commit/${sha}`;
}

/** The commit the capo runs, when it was deployed and started, and whether main moved past it. */
function buildRows(b: Build | null): [string, ReactNode][] {
  if (!b) return [];
  const link = (href: string, text: string) => (
    <a href={href} target="_blank" rel="noreferrer" className="hover:underline">
      {text}
    </a>
  );
  const deployed =
    b.source === "deploy" && b.deployed_at ? (
      <>
        {relativeTime(b.deployed_at)}
        {b.pr ? (
          <>
            {" from "}
            {link(`https://github.com/${b.repo}/pull/${b.pr}`, `#${b.pr}`)}
          </>
        ) : null}
      </>
    ) : b.source === "checkout" ? (
      "run from a checkout"
    ) : (
      "unknown"
    );
  const behind =
    b.behind === null ? (
      "unknown"
    ) : b.behind === 0 ? (
      "up to date"
    ) : (
      <span className="text-wait">
        {b.behind} commit{b.behind === 1 ? "" : "s"} ahead
      </span>
    );
  return [
    ["Commit", b.commit ? link(commitUrl(b, b.commit), b.commit.slice(0, 7)) : "unknown"],
    ["Deployed", deployed],
    ["Started", relativeTime(b.started_at)],
    [b.branch, behind],
  ];
}

function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="truncate">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
}

export function relativeTime(t: number): string {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}
