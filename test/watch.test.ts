import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JobStore } from "../src/server/jobs.ts";
import { plan, Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import type { Dashboard } from "../src/shared/schema.ts";
import { pull, repo } from "./fakes.ts";

const dash = (repos: Dashboard["repos"]): Dashboard => ({ repos, fetched_at: 1, error: null });

const fio = repo("fio", {
  pulls: [
    pull(1, { mergeable: "conflicting" }),
    pull(2, { checks: "failure" }),
    pull(3),
    pull(4, { review: "approved", author: "ann" }),
    pull(5, { draft: true }),
  ],
  issues: [
    {
      number: 6,
      title: "feat: a",
      url: "u6",
      author: "josh",
      labels: ["p1", "size/small"],
      linked_prs: [],
      updated_at: "",
    },
    {
      number: 7,
      title: "feat: b",
      url: "u7",
      author: "josh",
      labels: [],
      linked_prs: [3],
      updated_at: "",
    },
    {
      number: 8,
      title: "feat: c",
      url: "u8",
      author: "ann",
      labels: [],
      linked_prs: [],
      updated_at: "",
    },
    {
      number: 9,
      title: "feat: d",
      url: "u9",
      author: "josh",
      labels: ["p3"],
      linked_prs: [],
      updated_at: "",
    },
    {
      number: 10,
      title: "feat: e (epic)",
      url: "u10",
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    },
    {
      number: 11,
      title: "feat: f",
      url: "u11",
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    },
  ],
});

describe("plan", () => {
  it("lists one candidate per PR and per issue without a PR", () => {
    const out = plan(dash([fio]), { me: "josh", activeJobs: () => 0, failedAttempts: () => 0 });
    expect(out.map((c) => [c.action, c.number, c.decision.verdict])).toEqual([
      ["resolve_conflicts", 1, "act"],
      ["fix_checks", 2, "act"],
      ["review_pr", 3, "act"],
      ["merge_pr", 4, "ask"],
      ["implement_issue", 6, "act"],
      ["implement_issue", 10, "skip"],
      ["implement_issue", 11, "ask"],
      ["implement_issue", 9, "ask"],
      ["implement_issue", 8, "ask"],
    ]);
  });
});

describe("Watch.tick", () => {
  it("queues acts, proposes asks, notes skips once, and never duplicates open work", () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const first = w.tick(dash([fio]), 1000);
    // One job per repo: the first act queues; the other acts wait for a later tick, unrecorded.
    // Asks are capped at three per repo per tick, highest priority first; skips are noted once.
    expect(first.map((x) => [x.action, x.number, x.status])).toEqual([
      ["resolve_conflicts", 1, "queued"],
      ["merge_pr", 4, "proposed"],
      ["implement_issue", 10, "skipped"],
      ["implement_issue", 11, "proposed"],
      ["implement_issue", 9, "proposed"],
    ]);
    const queued = jobs.list({ status: "queued" });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: "claude-code",
      project: "josh/fio",
      needs: { repos: ["josh/fio"], credentials: ["gh", "claude"] },
    });
    expect(String(queued[0]?.input.prompt)).toContain(
      "Resolve the merge conflicts on pull request josh/fio#1",
    );

    // A second tick with the same state adds nothing: the open work and the skips are known.
    expect(w.tick(dash([fio]), 2000)).toEqual([]);

    // Approving a proposal queues a job; dismissing closes it; a later tick does not re-propose while open.
    const proposed = w.list().filter((x) => x.status === "proposed");
    const merge = proposed.find((x) => x.action === "merge_pr");
    const approved = w.approve(merge?.id ?? "");
    expect(approved?.status).toBe("queued");
    expect(jobs.list({ status: "queued" })).toHaveLength(2);
    for (const x of proposed.filter((x) => x.action !== "merge_pr"))
      expect(w.dismiss(x.id)?.status).toBe("dismissed");
    // With the proposals closed, the next tick proposes the remaining ask.
    expect(w.tick(dash([fio]), 2500).map((x) => [x.action, x.number, x.status])).toEqual([
      ["implement_issue", 8, "proposed"],
    ]);

    // When the job finishes, the work row follows it, and the item is a fresh candidate again.
    const mac = {
      place: "local" as const,
      kinds: ["claude-code"],
      credentials: ["gh", "claude"],
      repos: ["josh/fio"],
      max_jobs: 2,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    };
    const firstJob = jobs.claim("mac", mac);
    const mergeJob = jobs.claim("mac", { ...mac, running: 1 });
    expect([firstJob?.id, mergeJob?.id]).toEqual([
      jobs.list().find((j) => String(j.input.prompt).includes("#1"))?.id,
      approved?.job_id,
    ]);
    jobs.finish(mergeJob?.id ?? "", { error: "could not" });
    expect(w.get(approved?.id ?? "")?.status).toBe("failed");
    const again = w.tick(dash([fio]), 3000);
    expect(again.map((x) => [x.action, x.number, x.rule])).toContainEqual([
      "merge_pr",
      4,
      "failed-before",
    ]);

    // Once the first job is done, the next act for the repo queues on the following tick.
    jobs.finish(firstJob?.id ?? "", { result: JobResult.parse({ done: "resolved" }) });
    const third = w.tick(dash([{ ...fio, pulls: fio.pulls.slice(1) }]), 4000);
    expect(third.map((x) => [x.action, x.status])).toEqual([["fix_checks", "queued"]]);
  });
});
