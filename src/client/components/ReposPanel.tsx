import { ChevronDown, ChevronRight, Settings } from "lucide-react";
import { useState } from "react";
import type { Dashboard, ItemContext, RepoStatus } from "../../shared/schema.ts";
import { pullContext, repoContext } from "../lib/discussion.ts";
import { relativeTime } from "../lib/format.ts";
import { ChatAbout } from "./ChatAbout.tsx";
import { CheckDot, Muted } from "./Panel.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";
import { RepoSettings } from "./RepoSettings.tsx";
import { TagChips } from "./Tags.tsx";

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
  const [settings, setSettings] = useState(false);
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
          onClick={() => setSettings(true)}
          aria-label={`${repo.name} settings`}
          title="Settings"
          className="rounded-md p-0.5 text-muted hover:text-ink"
        >
          <Settings size={13} />
        </button>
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
      {settings && (
        <RepoSettings repo={`${repo.owner}/${repo.name}`} onClose={() => setSettings(false)} />
      )}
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
                      <a href={p.url} target="_blank" rel="noreferrer" className="hover:underline">
                        #{p.number} {p.title}
                      </a>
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
                <a
                  href={p.url}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 truncate hover:underline"
                >
                  <span className="truncate">
                    #{p.number} {p.title}
                  </span>
                </a>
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
