import type { Dashboard, ItemContext } from "../../../shared/schema.ts";
import type { JobsView, WatchView } from "../../lib/api.ts";
import { jobContext, pullContext } from "../../lib/discussion.ts";
import { ChatAbout } from "../ChatAbout.tsx";
import { relativeTime } from "../Panels.tsx";
import { TagChips } from "../Tags.tsx";
import { jobLabel, passOf, STEP_NEXT, STEP_NOW } from "./steps.ts";
import { Muted, RepoTag, Section } from "./ui.tsx";

/** Open PRs with their step in the lifecycle, then jobs running and queued. */
export function InFlight({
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
