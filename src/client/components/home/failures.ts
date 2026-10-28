import type { Job } from "../../../shared/jobs.ts";
import type { ActionView, JobsView } from "../../lib/api.ts";
import { errorMessage, type Folded, foldFailures, jobKey, writeKey } from "../../lib/failures.ts";
import { relativeTime } from "../Panels.tsx";
import { DAY, STEP_NOW } from "./steps.ts";

/** What a write does, as a noun phrase for "merge failed 3 times". */
const WRITE_NOUN: Record<string, string> = {
  merge_pr: "merge",
  merge_pull_request: "merge",
  ready_pr: "mark ready",
  file_issue: "filing the issue",
  comment_on_issue: "comment",
  open_pull_request: "opening the PR",
};

export const writeNoun = (kind: string) => WRITE_NOUN[kind] ?? kind.replaceAll("_", " ");

/** Writes that failed in the last day and have not gone through since, one group per write. */
export function failedWrites(actions: ActionView[]): Folded<ActionView>[] {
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
export function failedJobs(jobs: JobsView | null): Folded<Job>[] {
  return foldFailures(
    (jobs?.jobs ?? []).filter(
      (j) =>
        j.status === "done" || (j.status === "failed" && (j.finished_at ?? 0) > Date.now() - DAY),
    ),
    (j) => ({ key: jobKey(j), at: j.finished_at ?? j.created_at, ok: j.status === "done" }),
  );
}

export const times = (n: number) => (n > 1 ? ` ${n} times, last` : ",");

export function writeFailureLine(g: Folded<ActionView>): string {
  const a = g.latest;
  return `${writeNoun(a.kind)} failed${times(g.count)} ${relativeTime(a.resolved_at ?? a.created_at)}: ${errorMessage(a.error)}`;
}

export function jobFailureLine(g: Folded<Job>): string {
  const j = g.latest;
  const what = STEP_NOW[String(j.input.action)] ?? "";
  return `${j.harness ?? j.kind}${what ? ` ${what}` : ""} failed${times(g.count)} ${relativeTime(j.finished_at ?? j.created_at)}: ${errorMessage(j.error)}`;
}
