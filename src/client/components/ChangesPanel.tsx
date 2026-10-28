import type { Change, Changes } from "../../shared/changes.ts";
import { relativeTime } from "../lib/format.ts";
import { CHECK_LABELS, CheckDot, Muted } from "./Panel.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";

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
                <a
                  href={c.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs hover:underline"
                >
                  {repo}#{c.number} {c.title} · {c.state} · {CHECK_LABELS[c.checks]}
                </a>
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
            {changes.map((c) => (
              <a
                key={`${c.repo}/${c.kind}/${c.ref}`}
                href={c.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-start gap-2 text-xs hover:underline"
              >
                <span className="pt-1">
                  <CheckDot state={c.state === "unknown" ? "unknown" : c.checks} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{c.title}</span>
                  <span className="block truncate text-muted">
                    {c.repo}
                    {c.kind === "pull" ? `#${c.number}` : `@${c.ref.slice(0, 7)}`} · {c.created_by}
                  </span>
                  <span className="text-muted">
                    {c.state === "unknown" ? "checks unknown" : CHECK_LABELS[c.checks]}
                    {c.updated_at && ` · ${relativeTime(Date.parse(c.updated_at))}`}
                  </span>
                </span>
              </a>
            ))}
          </div>
        );
      })}
      <p className="text-xs text-muted">Fetched {relativeTime(view.fetched_at)}</p>
    </div>
  );
}
