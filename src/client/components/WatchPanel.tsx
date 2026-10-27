import { useState } from "react";
import { proposalGuidance } from "../../shared/proposals.ts";
import { api, type WatchView } from "../lib/api.ts";
import { DependencyUpdates, dependencyGroups } from "./DependencyUpdates.tsx";
import { relativeTime } from "./Panels.tsx";
import { ProposalDetails } from "./ProposalDetails.tsx";
import { ReleaseDetails } from "./ReleaseDetails.tsx";
import { TagChips } from "./Tags.tsx";

const ACTION_LABEL: Record<string, string> = {
  implement_issue: "implement",
  check_release: "check release",
  review_pr: "review",
  fix_checks: "fix checks",
  resolve_conflicts: "resolve conflicts",
  merge_pr: "merge",
};

/** What the watch loop saw last and what it did: proposals to answer, work queued, skips with reasons. */
export function WatchPanel({ view, onChange }: { view: WatchView; onChange: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (id: string, what: "approve" | "dismiss") => {
    setBusy(id);
    setError(undefined);
    try {
      await api.work(id, what);
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const groups = dependencyGroups(view.work);
  const grouped = new Set(groups.flatMap((g) => g.work.map((w) => w.id)));
  const proposed = view.work.filter((w) => w.status === "proposed" && !grouped.has(w.id));
  const rest = view.work.filter((w) => w.status !== "proposed" && !grouped.has(w.id)).slice(0, 12);
  return (
    <div className="flex flex-col gap-2 text-xs">
      <p className="text-muted">
        {view.last
          ? `Looked ${relativeTime(view.last.at)}: ${view.last.candidates.length} candidate(s)${view.last.error ? `, ${view.last.error}` : ""}`
          : "Has not looked yet"}
      </p>
      {error && (
        <p role="alert" className="text-bad">
          Request failed: {error}
        </p>
      )}
      {groups.map((group) => (
        <DependencyUpdates
          key={group.key}
          group={group}
          busy={busy !== null}
          onMerge={(id) => void act(id, "approve")}
          onMergeAll={() => {
            setBusy(group.key);
            setError(undefined);
            void api
              .mergeDependencies(group.ready.map((w) => w.id))
              .then(onChange)
              .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(null));
          }}
        />
      ))}
      {proposed.map((w) => (
        <div key={w.id} className="rounded-lg border border-brand/40 p-2">
          <p>
            <span className="text-brand">{ACTION_LABEL[w.action] ?? w.action}</span>{" "}
            <a href={w.url} target="_blank" rel="noreferrer" className="hover:underline">
              {w.repo}#{w.number}
            </a>{" "}
            {w.title}
          </p>
          <TagChips tags={w.tags} />
          <p className="text-muted">
            {w.context?.waiting ?? proposalGuidance(w.action, w.rule, w.reason).waiting}
          </p>
          <ProposalDetails work={w} />
          {w.release && (
            <ReleaseDetails release={w.release} repo={w.repo} check={w.release_check} />
          )}
          {w.error && <p className="text-bad">last attempt: {w.error}</p>}
          <div className="mt-1 flex gap-1">
            <button
              type="button"
              disabled={
                busy === w.id || Boolean(w.action === "merge_pr" && w.release?.pending.length)
              }
              onClick={() => void act(w.id, "approve")}
              className={`rounded-full px-2 py-0.5 disabled:opacity-50 ${w.context?.recommendation?.choice === "approve" ? "bg-accent text-white" : "border border-line bg-card"}`}
            >
              {w.dependency && w.action === "merge_pr" ? "Merge" : "Approve"}
            </button>
            <button
              type="button"
              disabled={busy === w.id}
              onClick={() => void act(w.id, "dismiss")}
              className="rounded-full border border-line bg-card px-2 py-0.5 disabled:opacity-50"
            >
              Dismiss
            </button>
          </div>
        </div>
      ))}
      {(view.settings_changes ?? []).slice(0, 5).map((s) => (
        <div key={`${s.repo}|${s.key}|${s.at}`} className="flex items-center gap-2">
          <span className="w-16 shrink-0 text-muted">setting</span>
          <span className="truncate" title={`${relativeTime(s.at)}, from the ${s.by}`}>
            {s.repo.split("/")[1]}{" "}
            {s.key === "reset"
              ? `reset to defaults (${s.from ?? ""})`
              : `${s.key}: ${s.from} to ${s.to}`}
          </span>
          <span className="ml-auto shrink-0 text-muted">{s.by}</span>
        </div>
      ))}
      {rest.map((w) => (
        <div key={w.id}>
          <div className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-muted">{w.status}</span>
            <span className="shrink-0">{ACTION_LABEL[w.action] ?? w.action}</span>
            <a
              href={w.url}
              target="_blank"
              rel="noreferrer"
              className="truncate hover:underline"
              title={w.reason}
            >
              {w.repo.split("/")[1]}#{w.number} {w.title}
            </a>
          </div>
          <TagChips tags={w.tags} />
          {w.pass && (
            <p className="pl-18 text-muted">
              {w.pass.startsWith("after") ? w.pass : `by ${w.pass}`}
            </p>
          )}
          {w.error && <p className="pl-18 text-muted">last attempt: {w.error}</p>}
        </div>
      ))}
      {view.work.length === 0 && view.last && view.last.candidates.length > 0 && (
        <p className="text-muted">Nothing queued or proposed yet.</p>
      )}
    </div>
  );
}
