import { Check, GitMerge } from "lucide-react";
import type { ItemContext } from "../../../shared/schema.ts";
import type { ActionView, JobsView } from "../../lib/api.ts";
import { actionContext, jobContext } from "../../lib/discussion.ts";
import { ChatAbout } from "../ChatAbout.tsx";
import { relativeTime } from "../Panels.tsx";
import { Refs } from "../Refs.tsx";
import { TagChips } from "../Tags.tsx";
import { type Sort, sortRows } from "./filters.tsx";
import { DAY } from "./steps.ts";
import { firstLine, Muted, RepoTag, Section } from "./ui.tsx";

/** What happened since the last visit: merges and other writes, and finished jobs. */
export function Lately({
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
