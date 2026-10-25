import type { ActionView, JobsView, WatchView } from "../src/client/lib/api.ts";
import { Job, JobResult } from "../src/shared/jobs.ts";
import { pull, repo } from "./fakes.ts";

const now = Date.now();
export const dashboard = {
  repos: [repo("fio", { pulls: [pull(7, { body: "PR description" })] })],
  fetched_at: now,
  error: null,
};
export const baseJob = Job.parse({
  id: "job-failed",
  project: "josh/fio",
  kind: "codex",
  input: { number: 3, title: "feat: build it" },
  needs: {},
  harness: "codex",
  status: "failed",
  place: "local",
  worker: "worker1",
  created_at: now,
  claimed_at: now,
  finished_at: now,
  error: "failed command\nfull error details",
  result: {
    done: "Work completed",
    next: "Review it",
    decisions: "Kept the API",
    attention: [
      { id: "question", kind: "question", text: "Which approach?", options: ["A", "B"] },
      { id: "approval", kind: "approval", text: "Approve the approach?" },
      {
        id: "choice",
        kind: "choice",
        text: "Choose the approach",
        options: ["A", "B"],
        recommended: "b",
      },
      { id: "discuss", kind: "discuss", text: "Discuss the approach" },
    ],
  },
});
export const jobs: JobsView = {
  jobs: [
    baseJob,
    {
      ...baseJob,
      id: "job-running",
      status: "running",
      result: null,
      error: null,
      input: { command: "npm test" },
    },
    {
      ...baseJob,
      id: "job-done",
      status: "done",
      // Done before the failure, so it does not settle it.
      finished_at: now - 60_000,
      error: null,
      result: JobResult.parse({ ...baseJob.result, attention: [] }),
    },
  ],
  workers: [],
  live: [],
  sprites: [],
  usage: {},
  harnesses: [],
};
const action: ActionView = {
  id: "write-proposed",
  kind: "comment_on_issue",
  summary: "Comment on josh/fio#3",
  input: { repo: "josh/fio", number: 3, body: "Comment body" },
  status: "proposed",
  result: null,
  error: null,
  created_at: now,
  resolved_at: null,
};
export const actions: ActionView[] = [
  action,
  { ...action, id: "write-failed", status: "failed", error: "403 denied", resolved_at: now },
  {
    ...action,
    id: "write-done",
    status: "done",
    result: { url: "https://github.com/josh/fio/issues/3#c1" },
    resolved_at: now - 60_000,
  },
];
export const watch: WatchView = {
  last: null,
  work: [
    {
      id: "proposal",
      repo: "josh/fio",
      action: "implement_issue",
      number: 9,
      title: "feat: proposal",
      url: "https://github.com/josh/fio/issues/9",
      verdict: "ask",
      rule: "approval",
      reason: "needs a decision",
      status: "proposed",
      job_id: null,
      error: null,
      updated_at: now,
    },
  ],
};
