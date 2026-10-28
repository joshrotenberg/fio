import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { JobStore } from "../src/server/jobs.ts";
import { Lanes } from "../src/server/lanes.ts";
import { plan, Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import type { Dashboard } from "../src/shared/schema.ts";
import { FakeGitHub, pull, repo } from "./fakes.ts";

const queuedHarness = (jobs: JobStore) => jobs.list({ status: "queued" }).map((j) => j.harness);
const dash = (repos: Dashboard["repos"]): Dashboard => ({ repos, fetched_at: 1, error: null });
const noDeps = {
  me: "josh",
  activeJobs: () => 0,
  failedAttempts: () => 0,
  harnesses: ["claude-code", "codex"] as ("claude-code" | "codex")[],
  checkOf: () => undefined,
};

const fio = repo("fio", {
  pulls: [
    pull(1, { mergeable: "conflicting" }),
    pull(2, { checks: "failure" }),
    pull(3, { body: "Built by fio (claude-code)" }),
    pull(4, { review: "approved", author: "ann" }),
    pull(5, { draft: true, body: "Built by fio (claude-code)" }),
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
  it("lists one candidate per PR and per issue without a PR", async () => {
    const reviews: Record<string, "approve" | "changes"> = {
      "4:sha4": "approve",
      "5:sha5": "changes",
    };
    const out = plan(dash([fio]), {
      me: "josh",
      activeJobs: () => 0,
      failedAttempts: () => 0,
      reviewOf: (_repo, n, sha) => {
        const v = reviews[`${n}:${sha}`];
        return v
          ? { repo: "josh/fio", number: n, sha, harness: "codex", verdict: v, job_id: "j", at: 1 }
          : undefined;
      },
      harnesses: ["claude-code", "codex"],
      checkOf: () => undefined,
    });
    // PR 3 was built by claude-code, so codex reviews it; PR 4 is reviewed and approved, so it merges
    // (and asks, being a contributor's); PR 5 is a draft with a review asking for changes.
    expect(out.map((c) => [c.action, c.number, c.decision.verdict, c.harness])).toEqual([
      ["resolve_conflicts", 1, "act", null],
      ["fix_checks", 2, "act", null],
      ["review_pr", 3, "act", "codex"],
      ["merge_pr", 4, "ask", null],
      ["address_review", 5, "act", "claude-code"],
      ["implement_issue", 6, "act", null],
      ["implement_issue", 10, "skip", null],
      ["implement_issue", 11, "ask", null],
      ["implement_issue", 9, "ask", null],
      ["implement_issue", 8, "ask", null],
    ]);
  });

  it("walks a PR through review, ready, and merge", async () => {
    const base = pull(7, { draft: true, body: "Built by fio (codex)" });
    const none = plan(dash([repo("fio", { pulls: [base] })]), {
      ...noDeps,
      reviewOf: () => undefined,
    });
    expect(none.map((c) => [c.action, c.harness])).toEqual([["review_pr", "claude-code"]]);
    const approved = {
      repo: "josh/fio",
      number: 7,
      sha: "sha7",
      harness: "claude-code",
      verdict: "approve" as const,
      job_id: "j",
      at: 1,
    };
    const ready = plan(dash([repo("fio", { pulls: [base] })]), {
      ...noDeps,
      reviewOf: () => approved,
    });
    expect(ready.map((c) => [c.action, c.harness])).toEqual([["ready_pr", "codex"]]);
    const merge = plan(dash([repo("fio", { pulls: [{ ...base, draft: false }] })]), {
      ...noDeps,
      reviewOf: () => approved,
    });
    expect(merge.map((c) => [c.action, c.decision.verdict])).toEqual([["merge_pr", "act"]]);
    // A new head commit invalidates the review.
    const moved = plan(dash([repo("fio", { pulls: [{ ...base, head_sha: "sha8" }] })]), {
      ...noDeps,
      reviewOf: (_r, _n, sha) => (sha === "sha7" ? approved : undefined),
    });
    expect(moved.map((c) => c.action)).toEqual(["review_pr"]);
    // No commits yet: nothing to do.
    expect(
      plan(dash([repo("fio", { pulls: [{ ...base, commits: 0 }] })]), {
        ...noDeps,
        reviewOf: () => undefined,
      }),
    ).toEqual([]);
  });
});

describe("Watch.tick", () => {
  it("queues acts, proposes asks, notes skips once, and never duplicates open work", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh", { repoActs: 1 });
    const first = await w.tick(dash([fio]), 1000);
    // One act per repo per pass here: the first queues; the others wait for a later tick, unrecorded.
    // Open implement_issue proposals are capped at three per repo, highest priority first; skips are noted once.
    expect(first.map((x) => [x.action, x.number, x.status])).toEqual([
      ["resolve_conflicts", 1, "queued"],
      ["implement_issue", 10, "skipped"],
      ["implement_issue", 11, "proposed"],
      ["implement_issue", 9, "proposed"],
      ["implement_issue", 8, "proposed"],
    ]);
    expect(queuedHarness(jobs)).toEqual(["claude-code"]);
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
    expect(await w.tick(dash([fio]), 2000)).toEqual([]);

    // Approving a proposal queues a job; dismissing closes it; a later tick does not re-propose while open.
    const proposed = w.list().filter((x) => x.status === "proposed");
    const eleven = proposed.find((x) => x.number === 11);
    const approved = await w.approve(eleven?.id ?? "");
    expect(approved?.status).toBe("queued");
    // Round robin: the second agent job this month goes to codex.
    expect(
      jobs
        .list({ status: "queued" })
        .map((j) => j.harness)
        .sort(),
    ).toEqual(["claude-code", "codex"]);
    for (const x of proposed.filter((x) => x.number !== 11))
      expect(w.dismiss(x.id)?.status).toBe("dismissed");
    // With the proposals closed, nothing is left to propose: the dismissed ones hold for a week.
    expect(await w.tick(dash([fio]), 2500)).toEqual([]);

    // When the job finishes, the work row follows it, and the item is a fresh candidate again.
    const mac = {
      place: "local" as const,
      kinds: ["claude-code", "codex"],
      credentials: ["gh", "claude", "codex"],
      repos: ["josh/fio"],
      max_jobs: 2,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    };
    const claimed = [jobs.claim("mac", mac), jobs.claim("mac", { ...mac, running: 1 })];
    const firstJob = claimed.find((j) => String(j?.input.prompt).includes("#1"));
    const elevenJob = claimed.find((j) => j?.id === approved?.job_id);
    expect(firstJob && elevenJob).toBeTruthy();
    jobs.finish(elevenJob?.id ?? "", { error: "could not" });
    expect(w.get(approved?.id ?? "")?.status).toBe("failed");
    const again = await w.tick(dash([fio]), 3000);
    expect(again.map((x) => [x.action, x.number, x.rule])).toContainEqual([
      "implement_issue",
      11,
      "failed-before",
    ]);

    // Once the first job is done, the next act for the repo queues on the following tick.
    jobs.finish(firstJob?.id ?? "", { result: JobResult.parse({ done: "resolved" }) });
    const third = await w.tick(dash([{ ...fio, pulls: fio.pulls.slice(1) }]), 4000);
    expect(third.map((x) => [x.action, x.status])).toEqual([["fix_checks", "queued"]]);
  });

  it("holds an issue whose implementation finished done until the issue changes", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issue = (updated_at: string) => ({
      number: 116,
      title: "refactor: split app.ts",
      url: "u116",
      author: "josh",
      labels: ["p1", "size/small"],
      linked_prs: [],
      updated_at,
    });
    const before = "2020-01-01T00:00:00Z";
    const first = await w.tick(dash([repo("fio", { issues: [issue(before)] })]), 1000);
    expect(first.map((x) => [x.action, x.number, x.status])).toEqual([
      ["implement_issue", 116, "queued"],
    ]);
    const mac = {
      place: "local" as const,
      kinds: ["claude-code", "codex"],
      credentials: ["gh", "claude", "codex"],
      repos: ["josh/fio"],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    };
    const job = jobs.claim("mac", mac);
    // The job finishes done but opens nothing GitHub links to the issue ("Part of #116").
    jobs.finish(job?.id ?? "", {
      result: JobResult.parse({ done: "opened PRs that say Part of" }),
    });
    expect(w.get(first[0]?.id ?? "")?.status).toBe("done");

    const again = await w.tick(dash([repo("fio", { issues: [issue(before)] })]), 2000);
    expect(again.map((x) => [x.action, x.number, x.status, x.rule])).toEqual([
      ["implement_issue", 116, "skipped", "no-progress"],
    ]);
    expect(jobs.list({ status: "queued" })).toEqual([]);
    // Unchanged, later ticks stay quiet.
    expect(await w.tick(dash([repo("fio", { issues: [issue(before)] })]), 3000)).toEqual([]);
    expect(jobs.list({ status: "queued" })).toEqual([]);

    // A new label, comment or edit moves updated_at past the run, which re-arms it.
    const later = new Date(Date.now() + 60_000).toISOString();
    const rearmed = await w.tick(dash([repo("fio", { issues: [issue(later)] })]), 4000);
    expect(rearmed.map((x) => [x.action, x.number, x.status])).toEqual([
      ["implement_issue", 116, "queued"],
    ]);
  });

  it("does not let open issue proposals suppress a PR lifecycle ask", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issue = (n: number) => ({
      number: n,
      title: `feat: ${n}`,
      url: `u${n}`,
      author: "ann",
      labels: [],
      linked_prs: [],
      updated_at: "",
    });
    const issues = [issue(20), issue(21), issue(22), issue(23)];
    const first = await w.tick(dash([repo("fio", { issues })]), 1000);
    expect(first.map((x) => x.status)).toEqual(["proposed", "proposed", "proposed"]);

    // A contributor's PR with an approving review on its head commit is a merge ask.
    const pr = pull(4, { draft: false, review: "approved", author: "ann" });
    db.prepare(
      "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("josh/fio", 4, pr.head_sha, "codex", "approve", "j", 1500);
    const next = await w.tick(dash([repo("fio", { issues, pulls: [pr] })]), 2000);
    expect(next.map((x) => [x.action, x.number, x.status])).toEqual([["merge_pr", 4, "proposed"]]);
  });

  it("records a review verdict from a finished review job and uses it on the next tick", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const pr = pull(3, { draft: true, body: "Built by fio (claude-code)" });
    const state = dash([repo("fio", { pulls: [pr] })]);
    const [review] = await w.tick(state, 1000);
    expect(review).toMatchObject({
      action: "review_pr",
      harness: "codex",
      status: "queued",
      sha: "sha3",
    });
    const job = jobs.get(review?.job_id ?? "");
    expect(job).toMatchObject({
      kind: "codex",
      harness: "codex",
      needs: { credentials: ["gh", "codex"] },
    });
    jobs.claim("mac", {
      place: "local",
      kinds: ["codex"],
      credentials: ["gh", "codex"],
      repos: ["josh/fio"],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(job?.id ?? "", {
      result: JobResult.parse({ done: "VERDICT: approve\nLooks right." }),
    });
    expect(w.reviewOf("josh/fio", 3, "sha3")).toMatchObject({
      verdict: "approve",
      harness: "codex",
    });
    const [ready] = await w.tick(state, 2000);
    // Without GitHub wired in, a direct step is left as a proposal.
    expect(ready).toMatchObject({ action: "ready_pr", harness: "claude-code", status: "proposed" });
  });
});

describe("profiles on watched work", () => {
  it("records the action's profile on the job and escalates after a failure", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const state = dash([repo("fio", { pulls: [pull(9, { checks: "failure" })] })]);
    const [first] = await w.tick(state, 1000);
    expect(jobs.get(first?.job_id ?? "")?.input.profile).toEqual({ tier: "mid", effort: "medium" });
    jobs.claim("mac", {
      place: "local",
      kinds: ["claude-code", "codex"],
      credentials: ["gh", "claude", "codex"],
      repos: ["josh/fio"],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(first?.job_id ?? "", { error: "no luck" });
    const [again] = await w.tick(state, 2000);
    expect(again?.status).toBe("proposed");
    const approved = await w.approve(again?.id ?? "");
    expect(jobs.get(approved?.job_id ?? "")?.input.profile).toEqual({
      tier: "strong",
      effort: "high",
    });
  });
});

describe("the proposal cap", () => {
  it("caps implement_issue proposals per repo but always records PR lifecycle asks", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issues = [11, 12, 13, 14, 15].map((n) => ({
      number: n,
      title: `feat: ${n}`,
      url: `u${n}`,
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    }));
    const state = dash([
      repo("fio", { issues, pulls: [pull(4, { review: "approved", author: "ann" })] }),
    ]);
    const first = await w.tick(state, 1000);
    expect(
      first.filter((x) => x.action === "implement_issue" && x.status === "proposed"),
    ).toHaveLength(3);
    // The contributor's PR gets reviewed (an act) regardless of the issue cap.
    expect(first.find((x) => x.action === "review_pr")?.status).toBe("queued");
    // A PR ask after a failed attempt is recorded even with three issue proposals open.
    const review = jobs.list({ status: "queued" }).find((j) => j.input.action === "review_pr");
    jobs.claim("mac", {
      place: "local",
      kinds: ["claude-code", "codex"],
      credentials: ["gh", "claude", "codex"],
      repos: ["josh/fio"],
      max_jobs: 2,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(review?.id ?? "", { error: "sandbox blocked gh" });
    const second = await w.tick(state, 2000);
    expect(second.map((x) => [x.action, x.status])).toEqual([["review_pr", "proposed"]]);
  });
});

describe("checks and direct steps", () => {
  const claim = {
    place: "local" as const,
    kinds: ["check", "claude-code", "codex"],
    credentials: ["gh", "claude", "codex"],
    repos: ["josh/fio"],
    max_jobs: 2,
    running: 0,
    cpus: 1,
    free_mb: 1,
    wait_ms: 0,
  };

  it("runs a check job when there is no CI, then reviews, then marks ready and merges directly", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const github = new FakeGitHub([]);
    const actions = new ActionStore(db);
    const w = new Watch(db, jobs, "josh", { github, actions });
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    const pr = pull(7, { draft: true, checks: "none", body: "Built by fio (codex)" });
    const state = dash([repo("fio", { pulls: [pr] })]);

    const [chk] = await w.tick(state, 1000);
    expect(chk).toMatchObject({ action: "check_pr", status: "queued" });
    const checkJob = jobs.get(chk?.job_id ?? "");
    expect(checkJob).toMatchObject({
      kind: "check",
      input: { repo: "josh/fio", branch: "feat/thing-7", sha: "sha7" },
    });
    jobs.claim("mac", claim);
    jobs.finish(checkJob?.id ?? "", {
      result: JobResult.parse({ done: "CHECKS: pass\nall good" }),
    });
    expect(w.checkOf("josh/fio", 7, "sha7")?.result).toBe("pass");

    const [rev] = await w.tick(state, 2000);
    expect(rev).toMatchObject({ action: "review_pr", harness: "claude-code", status: "queued" });
    jobs.claim("mac", claim);
    jobs.finish(rev?.job_id ?? "", { result: JobResult.parse({ done: "VERDICT: approve\nfine" }) });

    const [ready] = await w.tick(state, 3000);
    expect(ready).toMatchObject({ action: "ready_pr", status: "done" });
    expect(github.requests.map((r) => r.method)).toEqual(["GRAPHQL", "GRAPHQL"]);
    expect(actions.list().find((a) => a.kind === "ready_pr")).toMatchObject({
      kind: "ready_pr",
      status: "done",
    });

    const [merge] = await w.tick(dash([repo("fio", { pulls: [{ ...pr, draft: false }] })]), 4000);
    expect(merge).toMatchObject({ action: "merge_pr", status: "done" });
    expect(github.requests.slice(2)).toEqual([
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "squash", sha: "sha7" },
      },
      { method: "DELETE", path: "/repos/josh/fio/git/refs/heads/feat/thing-7", body: undefined },
    ]);
    expect(actions.list().find((a) => a.kind === "merge_pr")).toMatchObject({
      kind: "merge_pr",
      status: "done",
      result: { merged: true, sha: "mergesha" },
    });
    expect(jobs.list().filter((j) => j.kind !== "check" && j.input.action !== "review_pr")).toEqual(
      [],
    );
  });

  it("fails a check and asks for a fix; refuses a merge whose head moved", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const github = new FakeGitHub([]);
    const actions = new ActionStore(db);
    const w = new Watch(db, jobs, "josh", { github, actions });
    const pr = pull(8, { checks: "none" });
    const [chk] = await w.tick(dash([repo("fio", { pulls: [pr] })]), 1000);
    jobs.claim("mac", claim);
    jobs.finish(chk?.job_id ?? "", {
      result: JobResult.parse({ done: "CHECKS: fail\n1 test failed" }),
    });
    const [fix] = await w.tick(dash([repo("fio", { pulls: [pr] })]), 2000);
    expect(fix).toMatchObject({ action: "fix_checks", status: "queued" });
    // The fix job finds nothing to fix and pushes nothing: the stale fail is dropped and the
    // next tick checks the same head again instead of fixing it forever.
    jobs.claim("mac", claim);
    jobs.finish(fix?.job_id ?? "", {
      result: JobResult.parse({ done: "No failing checks found." }),
    });
    expect(w.checkOf("josh/fio", 8, "sha8")).toBeUndefined();
    const [again] = await w.tick(dash([repo("fio", { pulls: [pr] })]), 3000);
    expect(again).toMatchObject({ action: "check_pr", status: "queued" });

    // A merge decided on one head is refused when the PR has moved on.
    const w2 = new Watch(new DatabaseSync(":memory:"), jobs, "josh", { github, actions });
    const approved = pull(9, { review: "approved" });
    w2.recordCheck; // the direct step re-checks against the last look, which is what moves here
    await w2.tick(dash([repo("fio", { pulls: [approved] })]), 3000);
    const [m] = await w2.tick(
      dash([repo("fio", { pulls: [{ ...approved, head_sha: "sha9b" }] })]),
      4000,
    );
    expect(m === undefined || m.status !== "done").toBe(true);
  });
});

const livePull = (sha: string, state: Record<string, unknown> = {}) => ({
  state: "open",
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  head: { sha },
  ...state,
});

describe("merge gate", () => {
  const approve = (db: DatabaseSync, n: number, sha: string) =>
    db
      .prepare(
        "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES ('josh/fio', ?, ?, 'codex', 'approve', 'j', 1)",
      )
      .run(n, sha);
  const setup = () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const github = new FakeGitHub([]);
    const actions = new ActionStore(db);
    const w = new Watch(db, jobs, "josh", { github, actions });
    approve(db, 7, "sha7");
    return { db, jobs, github, actions, w };
  };
  const state = dash([repo("fio", { pulls: [pull(7)] })]);
  const merges = (github: FakeGitHub) => github.requests.filter((r) => r.method === "PUT");

  it("asks again next tick while GitHub has not computed mergeability", async () => {
    const { github, w } = setup();
    github.setRest(
      "/repos/josh/fio/pulls/7",
      livePull("sha7", { mergeable: null, mergeable_state: "unknown" }),
    );
    expect(await w.tick(state, 1000)).toEqual([]);
    expect(merges(github)).toEqual([]);
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    const [m] = await w.tick(state, 2000);
    expect(m).toMatchObject({ action: "merge_pr", status: "done", error: null });
    expect(merges(github)).toHaveLength(1);
  });

  it("uses an allowed method after passing the mergeability gate", async () => {
    const { github, actions, w } = setup();
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    github.setRest("/repos/josh/fio", {
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
    });
    const [m] = await w.tick(state, 1000);
    expect(m).toMatchObject({ action: "merge_pr", status: "done", error: null });
    expect(merges(github)).toEqual([
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "rebase", sha: "sha7" },
      },
    ]);
    expect(actions.list().find((a) => a.kind === "merge_pr")?.result).toMatchObject({
      merged: true,
      method: "rebase",
    });
  });

  it("routes a conflict GitHub reports before the merge to resolve_conflicts, once", async () => {
    const { github, jobs, w } = setup();
    github.setRest(
      "/repos/josh/fio/pulls/7",
      livePull("sha7", { mergeable: false, mergeable_state: "dirty" }),
    );
    const touched = await w.tick(state, 1000);
    expect(touched.map((x) => [x.action, x.status, x.error])).toEqual([
      ["merge_pr", "stale", "merge conflicts, resolve_conflicts queued"],
      ["resolve_conflicts", "queued", null],
    ]);
    expect(merges(github)).toEqual([]);
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual([
      "resolve_conflicts",
    ]);
    // The dashboard still says mergeable; the open fix keeps the next tick quiet.
    expect(await w.tick(state, 2000)).toEqual([]);
  });

  it("routes a 405 conflict from the merge call to resolve_conflicts without counting it as failed", async () => {
    const { github, jobs, w } = setup();
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    github.request = async (method: string, path: string, body?: Record<string, unknown>) => {
      github.requests.push({ method, path, body });
      throw new Error(
        `GitHub 405 for PUT ${path}: {"message":"Pull Request has merge conflicts","documentation_url":"https://docs.github.com"}`,
      );
    };
    const touched = await w.tick(state, 1000);
    expect(touched.map((x) => [x.action, x.status, x.error])).toEqual([
      ["merge_pr", "stale", "405 Pull Request has merge conflicts, resolve_conflicts queued"],
      ["resolve_conflicts", "queued", null],
    ]);
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual([
      "resolve_conflicts",
    ]);
    expect(w.list().filter((x) => x.status === "failed")).toEqual([]);
  });

  it("keeps the GitHub status and message on a failed merge", async () => {
    const { github, w } = setup();
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    github.request = async (_m: string, path: string) => {
      throw new Error(`GitHub 422 for PUT ${path}: {"message":"Base branch was modified"}`);
    };
    const [m] = await w.tick(state, 1000);
    expect(m).toMatchObject({
      action: "merge_pr",
      status: "failed",
      error: "422 Base branch was modified",
    });
  });

  it("keeps the same merge proposal while dashboard mergeability is unknown", async () => {
    const { github, w } = setup();
    const pub = (mergeable: "mergeable" | "unknown" = "mergeable") =>
      dash([repo("fio", { private: false, pulls: [pull(7, { mergeable })] })]);
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    const [p] = await w.tick(pub(), 1000);
    expect(p).toMatchObject({ action: "merge_pr", status: "proposed", rule: "public-repo" });

    expect(await w.tick(pub("unknown"), 2000)).toEqual([]);
    expect(await w.tick(pub(), 3000)).toEqual([]);
    // The same card at the same head; its context is refreshed each pass (#137).
    expect(w.list().map((x) => [x.id, x.status, x.rule, x.sha])).toEqual([
      [p?.id, "proposed", "public-repo", p?.sha],
    ]);
    expect(w.proposals().map((w) => w.id)).toEqual([p?.id]);
    expect(merges(github)).toEqual([]);
  });

  it("retires a merge proposal when the head moves, and keeps an unknown answer on the card", async () => {
    const db = new DatabaseSync(":memory:");
    const github = new FakeGitHub([]);
    const w = new Watch(db, new JobStore(db), "josh", { github, actions: new ActionStore(db) });
    const pub = (sha: string) =>
      dash([repo("fio", { private: false, pulls: [pull(7, { head_sha: sha })] })]);
    approve(db, 7, "sha7");
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    const [p] = await w.tick(pub("sha7"), 1000);
    expect(p).toMatchObject({ action: "merge_pr", status: "proposed", sha: "sha7" });

    // Go while GitHub is still computing: the proposal stays, with why.
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7", { mergeable_state: "unknown" }));
    expect(await w.approve(p?.id ?? "")).toMatchObject({
      status: "proposed",
      error: "not merged: GitHub has not computed mergeability yet",
    });

    // A new head, reviewed: the old proposal is retired with the reason and a new one made.
    approve(db, 7, "sha7b");
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7b"));
    const touched = await w.tick(pub("sha7b"), 2000);
    expect(touched.map((x) => [x.id === p?.id, x.status, x.sha])).toEqual([
      [true, "stale", "sha7"],
      [false, "proposed", "sha7b"],
    ]);
    expect(touched[0]?.error).toMatch(/^head moved from sha7 to sha7b/);
    expect(github.requests.filter((r) => r.method === "PUT")).toEqual([]);
  });
});

describe("stale proposals", () => {
  it("retires a proposal whose candidate left the plan", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issue = {
      number: 21,
      title: "feat: z",
      url: "u",
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    };
    const [p] = await w.tick(dash([repo("fio", { issues: [issue] })]), 1000);
    expect(p?.status).toBe("proposed");
    const [gone] = await w.tick(dash([repo("fio", { issues: [] })]), 2000);
    expect(gone).toMatchObject({ id: p?.id, status: "stale" });
    expect(w.list().filter((x) => x.status === "proposed")).toEqual([]);
  });

  it("keeps proposals when the dashboard failed to load", async () => {
    const db = new DatabaseSync(":memory:");
    const w = new Watch(db, new JobStore(db), "josh");
    const issue = {
      number: 21,
      title: "feat: z",
      url: "u",
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    };
    await w.tick(dash([repo("fio", { issues: [issue] })]), 1000);
    await w.tick({ repos: [], fetched_at: 2000, error: "GitHub temporarily unavailable" }, 2000);
    expect(w.proposals()).toHaveLength(1);
    await w.tick(dash([repo("fio", { issues: [issue] })]), 3000);
    expect(w.proposals()).toHaveLength(1);
  });

  it("keeps a proposal whose issue is open but outside the dashboard window", async () => {
    const db = new DatabaseSync(":memory:");
    const issue = (n: number) => ({
      number: n,
      title: "feat: z",
      url: "u",
      author: "josh",
      labels: ["p2"],
      linked_prs: [],
      updated_at: "",
    });
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/issues/1": { state: "open" },
      "/repos/josh/fio/issues/2": { state: "closed" },
    });
    const w = new Watch(db, new JobStore(db), "josh", { github: gh });
    await w.tick(dash([repo("fio", { issues: [issue(1), issue(2)] })]), 1000);
    expect(w.proposals()).toHaveLength(2);
    // Both left the window; only issue 2 is actually closed.
    await w.tick(dash([repo("fio", { issues: [issue(3)] })]), 2000);
    expect(
      w
        .proposals()
        .map((p) => p.number)
        .sort(),
    ).toEqual([1, 3]);
  });

  it("lists every open proposal and resolves prefixes beyond any window", () => {
    const db = new DatabaseSync(":memory:");
    const w = new Watch(db, new JobStore(db), "josh");
    for (let i = 0; i < 260; i++) {
      db.prepare(
        "INSERT INTO work (id, action, repo, number, title, url, verdict, rule, reason, status, created_at, updated_at) VALUES (?, 'implement_issue', 'a/b', ?, 't', 'u', 'ask', 'r', 'r', 'proposed', ?, ?)",
      ).run(`id-${i}`, i, i, i);
    }
    expect(w.proposals()).toHaveLength(260);
    expect(w.findProposal("id-0")?.id).toBe("id-0");
  });
});

describe("act order", () => {
  it("gives the slot to an older PR's conflict over a newer PR's check", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh", { repoActs: 1 });
    const r = repo("fio", {
      // Newest first, as the dashboard lists them.
      pulls: [
        pull(114, { checks: "none", body: "Built by fio (claude-code)" }),
        pull(84, { mergeable: "conflicting" }),
      ],
      issues: [],
    });
    const first = await w.tick(dash([r]), 1000);
    expect(first.filter((x) => x.status === "queued").map((x) => [x.action, x.number])).toEqual([
      ["resolve_conflicts", 84],
    ]);
  });

  it("finishes a PR's step before starting an issue", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh", { repoActs: 1 });
    const r = repo("fio", {
      pulls: [pull(40, { checks: "failure" })],
      issues: [
        {
          number: 50,
          title: "feat: new",
          url: "u50",
          author: "josh",
          labels: ["p1", "size/small"],
          linked_prs: [],
          updated_at: "",
        },
      ],
    });
    const first = await w.tick(dash([r]), 1000);
    expect(first.filter((x) => x.status === "queued").map((x) => [x.action, x.number])).toEqual([
      ["fix_checks", 40],
    ]);
  });
});

describe("dependency bot lifecycle", () => {
  const dep = (n: number, extra: Parameters<typeof pull>[1] = {}) =>
    pull(n, {
      author: "dependabot[bot]",
      branch: `dependabot/npm/pkg-${n}`,
      title: "chore(deps): bump pkg from 1.0.0 to 1.0.1",
      files: ["package.json"],
      ...extra,
    });
  const setup = (pulls = [dep(1)], privateRepo = true) => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const r = repo("fio", { pulls, private: privateRepo });
    const github = new FakeGitHub([r]);
    for (const p of pulls)
      github.setRest(`/repos/josh/fio/pulls/${p.number}`, livePull(p.head_sha, { body: p.body }));
    github.setRest("/repos/josh/fio", {
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
      allow_auto_merge: false,
    });
    const actions = new ActionStore(db);
    const w = new Watch(db, jobs, "josh", { github, actions });
    return { db, jobs, r, github, actions, w, state: dash([r]) };
  };
  const merges = (github: FakeGitHub) => github.requests.filter((r) => r.method === "PUT");

  it("merges every green private update directly without agent review", async () => {
    const { w, jobs, github, state } = setup([dep(1), dep(2)]);
    expect((await w.tick(state)).map((w) => [w.action, w.status])).toEqual([
      ["merge_pr", "done"],
      ["merge_pr", "done"],
    ]);
    expect(jobs.list()).toHaveLength(0);
    expect(merges(github).map((r) => r.body)).toEqual([
      { merge_method: "rebase", sha: "sha1" },
      { merge_method: "rebase", sha: "sha2" },
    ]);
  });

  it("proposes public updates and merges the displayed batch without jobs", async () => {
    const { w, jobs, github, state } = setup([dep(1), dep(2)], false);
    const rows = await w.tick(state);
    expect(rows.map((w) => w.status)).toEqual(["proposed", "proposed"]);
    expect(await w.approveDependencies(rows.map((w) => w.id))).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "done" })]),
    );
    expect(merges(github)).toHaveLength(2);
    expect(jobs.list()).toHaveLength(0);
  });

  it("enables pinned auto-merge for Merge all when the repository allows it", async () => {
    const { w, jobs, github, state } = setup([dep(1), dep(2)], false);
    github.setRest("/repos/josh/fio", {
      allow_auto_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
    });
    const original = github.graphql.bind(github);
    github.graphql = async <T>(query: string, variables?: Record<string, unknown>): Promise<T> => {
      if (query.includes("pullRequest(number"))
        return {
          repository: {
            pullRequest: { id: `PR_${variables?.number}`, headRefOid: `sha${variables?.number}` },
          },
        } as T;
      return original<T>(query, variables);
    };
    const rows = await w.tick(state);
    const results = await w.approveDependencies(rows.map((w) => w.id));
    expect(results.every((w) => w.status === "done")).toBe(true);
    expect(merges(github)).toHaveLength(0);
    expect(github.requests.filter((r) => r.method === "GRAPHQL").map((r) => r.body)).toEqual([
      { id: "PR_1", sha: "sha1", method: "REBASE" },
      { id: "PR_2", sha: "sha2", method: "REBASE" },
    ]);
    expect(jobs.list()).toHaveLength(0);
    expect(
      await w.tick(
        dash([
          {
            ...repo("fio", { private: false }),
            pulls: [dep(1, { auto_merge: true }), dep(2, { auto_merge: true })],
          },
        ]),
      ),
    ).toEqual([]);
  });

  it("keeps majors, unknown versions, and workflow updates out of Merge all", async () => {
    const { w, github, state } = setup(
      [
        dep(1, { title: "bump pkg from 1.9.0 to 2.0.0" }),
        dep(2, { files: [".github/workflows/ci.yml"] }),
        dep(3, { title: "Bump the npm_and_yarn group", body: "No version details" }),
      ],
      false,
    );
    const rows = await w.tick(state);
    expect(rows.map((w) => [w.status, w.rule])).toEqual([
      ["proposed", "dependency-major"],
      ["proposed", "reach-files"],
      ["proposed", "dependency-unknown"],
    ]);
    await expect(w.approveDependencies(rows.map((w) => w.id))).rejects.toThrow(
      "expected dependency merge proposals",
    );
    expect((await w.approve(rows[0]?.id ?? ""))?.status).toBe("done");
    expect(merges(github)).toHaveLength(1);
  });

  it("rejects stored public batch proposals with unknown versions", async () => {
    const { db, w, github, state } = setup([dep(1)], false);
    const rows = await w.tick(state);
    db.prepare("UPDATE work SET dependency = ? WHERE id = ?").run(
      JSON.stringify({ bot: "dependabot", major: false, versions: [] }),
      rows[0]?.id ?? "",
    );
    await expect(w.approveDependencies(rows.map((w) => w.id))).rejects.toThrow(
      "expected dependency merge proposals",
    );
    expect(merges(github)).toHaveLength(0);
  });

  it("requests a Dependabot rebase once per head, surviving restarts", async () => {
    const { db, w, jobs, github, actions, state, r } = setup(
      [dep(1, { mergeable: "conflicting" })],
      false,
    );
    expect((await w.tick(state))[0]).toMatchObject({ action: "rebase_dependency", status: "done" });
    expect(await new Watch(db, jobs, "josh", { github, actions }).tick(state)).toEqual([]);
    expect(github.posts).toEqual([
      { path: "/repos/josh/fio/issues/1/comments", body: { body: "@dependabot rebase" } },
    ]);
    const first = r.pulls[0];
    if (!first) throw new Error("missing dependency fixture");
    first.head_sha = "sha2";
    github.setRest("/repos/josh/fio/pulls/1", livePull("sha2"));
    await w.tick(state);
    expect(github.posts).toHaveLength(2);
    expect(jobs.list()).toHaveLength(0);
  });

  it("ticks only Renovate's rebase checkbox on the fresh body", async () => {
    const { w, jobs, github, state } = setup([
      dep(1, { author: "renovate[bot]", branch: "renovate/pkg", mergeable: "conflicting" }),
    ]);
    github.setRest(
      "/repos/josh/fio/pulls/1",
      livePull("sha1", {
        body: "New text\n- [ ] unrelated\n- [ ] <!-- rebase-check -->rebase/retry this PR\n",
      }),
    );
    expect((await w.tick(state))[0]?.status).toBe("done");
    expect(github.requests).toEqual([
      {
        method: "PATCH",
        path: "/repos/josh/fio/pulls/1",
        body: {
          body: "New text\n- [ ] unrelated\n- [x] <!-- rebase-check -->rebase/retry this PR\n",
        },
      },
    ]);
    expect(jobs.list()).toHaveLength(0);
  });

  it.each([false, true])(
    "keeps failing CI visible and never queues repairs (auto-merge: %s)",
    async (auto_merge) => {
      const { w, jobs, state } = setup([dep(1, { checks: "failure", auto_merge })]);
      expect((await w.tick(state))[0]).toMatchObject({
        action: "dependency_status",
        status: "skipped",
        reason: "checks failure; mergeable",
      });
      expect(jobs.list()).toHaveLength(0);
    },
  );

  it("runs repository checks without CI and merges only a passing head", async () => {
    const { db, w, jobs, state } = setup([dep(1, { checks: "none" })]);
    const [check] = await w.tick(state);
    expect(check?.action).toBe("check_pr");
    const jobId = check?.job_id ?? "";
    expect(jobs.get(jobId)?.kind).toBe("check");
    jobs.claim("mac", {
      place: "local",
      kinds: ["check"],
      credentials: ["gh"],
      repos: ["josh/fio"],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(jobId, { result: JobResult.parse({ done: "CHECKS: fail" }) });
    expect((await w.tick(state))[0]).toMatchObject({
      action: "dependency_status",
      reason: "repository checks failed",
    });
    db.prepare("UPDATE checks SET result = 'pass' WHERE job_id = ?").run(jobId);
    expect((await w.tick(state))[0]).toMatchObject({ action: "merge_pr", status: "done" });
  });

  it("refuses changed or failing heads at confirmation", async () => {
    for (const extra of [
      { head_sha: "moved" },
      { checks: "failure" as const },
      { review: "changes_requested" as const },
    ]) {
      const { w, github, state, r } = setup([dep(1)], false);
      const [row] = await w.tick(state);
      r.pulls[0] = dep(1, extra);
      const result = await w.approve(row?.id ?? "");
      expect(["stale", "failed"]).toContain(result?.status);
      expect(merges(github)).toHaveLength(0);
    }
  });

  it("routes newly discovered conflicts to the bot, never an agent", async () => {
    const { w, github, jobs, state } = setup();
    github.setRest(
      "/repos/josh/fio/pulls/1",
      livePull("sha1", { mergeable: false, mergeable_state: "dirty" }),
    );
    const rows = await w.tick(state);
    expect(rows.some((w) => w.action === "rebase_dependency" && w.status === "done")).toBe(true);
    expect(github.posts).toHaveLength(1);
    expect(jobs.list()).toHaveLength(0);
  });
});

it("does not count a blocked dependency as a rebase attempt", async () => {
  const db = new DatabaseSync(":memory:");
  const jobs = new JobStore(db);
  const p = pull(1, { author: "dependabot", mergeable: "conflicting", labels: ["blocked"] });
  const r = repo("fio", { pulls: [p] });
  const gh = new FakeGitHub([r], { "/repos/josh/fio/pulls/1": livePull("sha1") });
  const w = new Watch(db, jobs, "josh", { github: gh, actions: new ActionStore(db) });
  expect((await w.tick(dash([r])))[0]?.status).toBe("skipped");
  p.labels = [];
  expect((await w.tick(dash([r])))[0]?.status).toBe("done");
  expect(gh.posts).toHaveLength(1);
});
describe("plain merge first", () => {
  const worker = {
    place: "local" as const,
    kinds: ["plain_merge", "claude-code", "codex", "check"],
    credentials: ["gh", "claude", "codex"],
    repos: ["josh/fio"],
    max_jobs: 4,
    running: 0,
    cpus: 1,
    free_mb: 1,
    wait_ms: 0,
  };
  const conflicted = repo("fio", { pulls: [pull(7, { mergeable: "conflicting" })], issues: [] });
  const setup = () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    // A live worker that runs plain merges; it has nothing to claim yet.
    expect(jobs.claim("mac", worker)).toBeUndefined();
    return { db, jobs, w: new Watch(db, jobs, "josh") };
  };
  const finishMerge = async (jobs: JobStore, w: Watch, done: string) => {
    await w.tick(dash([conflicted]), 1000);
    const job = jobs.claim("mac", worker);
    expect(job).toMatchObject({
      kind: "plain_merge",
      input: { branch: "feat/thing-7", sha: "sha7", base: "main", number: 7 },
    });
    jobs.finish(job?.id ?? "", { result: JobResult.parse({ done }) });
    return w.list().find((x) => x.action === "resolve_conflicts");
  };

  it("finishes the work when the merge pushed, and counts its check for the new head", async () => {
    const { jobs, w } = setup();
    const work = await finishMerge(jobs, w, "MERGE: pushed abc1234def\nMerged with no model.");
    expect(work?.status).toBe("done");
    expect(w.checkOf("josh/fio", 7, "abc1234def")?.result).toBe("pass");
    expect(jobs.list({ status: "queued" })).toEqual([]);
  });

  it.each(["pushed abc1234def", "moved", "conflict"])(
    "starts a fresh follow-up pass after a plain merge reports %s",
    async (outcome) => {
      const db = new DatabaseSync(":memory:");
      const jobs = new JobStore(db);
      jobs.claim("mac", worker);
      let refreshes = 0;
      const w = new Watch(db, jobs, "josh", {
        refresh: async () => {
          refreshes++;
          return dash([repo("fio", { pulls: [], issues: [] })]);
        },
        followUpMs: 60_000,
      });
      await finishMerge(jobs, w, `MERGE: ${outcome}`);
      const plain = jobs.list().find((j) => j.kind === "plain_merge");
      expect(plain?.input.pass).toBe("timer");
      await w.flushFollowUps(3000);
      expect(refreshes).toBe(1);
      expect(await w.flushFollowUps(4000)).toEqual([]);
      expect(refreshes).toBe(1);
    },
  );

  it("hands a merge that still conflicts to an agent, naming the files", async () => {
    const { jobs, w } = setup();
    const work = await finishMerge(jobs, w, "MERGE: conflict\nConflicted files: src/server/app.ts");
    expect(work?.status).toBe("queued");
    expect(work?.error).toBe("plain merge: conflict; handed to an agent");
    const agent = jobs.list({ status: "queued" });
    expect(agent).toHaveLength(1);
    expect(agent[0]?.id).toBe(work?.job_id);
    expect(agent[0]?.kind).not.toBe("plain_merge");
    expect(String(agent[0]?.input.prompt)).toContain("Conflicted files: src/server/app.ts");
    // The same head is not merged plainly twice: the agent's failure leaves the next try to an agent.
    const claimed = jobs.claim("mac", worker);
    jobs.finish(claimed?.id ?? "", { error: "could not" });
    await w.tick(dash([conflicted]), 2000);
    expect(jobs.list({ status: "queued" }).map((j) => j.kind)).not.toContain("plain_merge");
  });

  it("retires the work when the branch moved during the merge", async () => {
    const { jobs, w } = setup();
    const work = await finishMerge(jobs, w, "MERGE: moved\nThe branch moved.");
    expect(work?.status).toBe("stale");
    expect(jobs.list({ status: "queued" })).toEqual([]);
  });

  it("goes to an agent when the only plain merge worker cannot claim this repo's job", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    // An updated worker that runs plain merges, but only for another repo.
    expect(jobs.claim("new", { ...worker, repos: ["josh/other"] })).toBeUndefined();
    // One that runs plain merges for this repo but lacks the gh credential.
    expect(jobs.claim("nogh", { ...worker, credentials: ["claude"] })).toBeUndefined();
    // An older agent worker for this repo that does not know plain_merge.
    const old = { ...worker, kinds: ["claude-code", "codex", "check"] };
    expect(jobs.claim("old", old)).toBeUndefined();
    const w = new Watch(db, jobs, "josh");
    await w.tick(dash([conflicted]), 1000);
    expect(jobs.list({ status: "queued" }).map((j) => j.kind)).toEqual(["claude-code"]);
    expect(jobs.claim("old", old)?.kind).toBe("claude-code");
  });

  it("goes straight to an agent when no live worker runs plain merges", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    await w.tick(dash([conflicted]), 1000);
    expect(jobs.list({ status: "queued" }).map((j) => j.kind)).toEqual(["claude-code"]);
  });
});

describe("review carry", () => {
  const reviewed = "a".repeat(40);
  const merged = "m".repeat(40);
  const setup = (after: string, mergedMode = "100644") => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const tree = (mode: string) => ({
      truncated: false,
      tree: [
        { path: "src", mode: "040000", type: "tree" },
        { path: "src/a.ts", mode, type: "blob" },
      ],
    });
    const gh = new FakeGitHub([], {
      [`/repos/josh/fio/git/trees/${reviewed}`]: tree("100644"),
      [`/repos/josh/fio/git/trees/${merged}`]: tree(mergedMode),
      [`/repos/josh/fio/commits/${merged}`]: { parents: [{ sha: reviewed }, { sha: "main1" }] },
      [`/repos/josh/fio/compare/main...${reviewed}`]: {
        files: [{ filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@\n a\n+b\n c" }],
      },
      [`/repos/josh/fio/compare/main...${merged}`]: {
        files: [{ filename: "src/a.ts", patch: after }],
      },
    });
    db.exec(
      "CREATE TABLE IF NOT EXISTS reviews (repo TEXT NOT NULL, number INTEGER NOT NULL, sha TEXT NOT NULL, harness TEXT NOT NULL, verdict TEXT NOT NULL, job_id TEXT NOT NULL, at INTEGER NOT NULL)",
    );
    db.prepare(
      "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES ('josh/fio', 8, ?, 'codex', 'approve', 'job-r', 1)",
    ).run(reviewed);
    const w = new Watch(db, jobs, "josh", { github: gh });
    const r = repo("fio", {
      pulls: [pull(8, { head_sha: merged, body: "Built by fio (claude-code)", draft: true })],
      issues: [],
    });
    return { jobs, w, r };
  };

  it("keeps the approval when a merge of main leaves the PR's own changes as they were", async () => {
    const { jobs, w, r } = setup("@@ -10,2 +10,3 @@\n a\n+b\n c");
    const touched = await w.tick(dash([r]), 1000);
    expect(touched.map((x) => [x.action, x.status, x.rule])).toEqual([
      ["review_pr", "done", "carried"],
    ]);
    // The next pass sees the carried approval and moves on to ready.
    expect((await w.tick(dash([r]), 2000)).map((x) => x.action)).toEqual(["ready_pr"]);
    expect(w.reviewOf("josh/fio", 8, merged)).toMatchObject({
      verdict: "approve",
      harness: "codex",
    });
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).not.toContain("review_pr");
  });

  it("asks for a new review when the merge changes a file's mode with the same patch", async () => {
    const { jobs, w, r } = setup("@@ -10,2 +10,3 @@\n a\n+b\n c", "100755");
    const touched = await w.tick(dash([r]), 1000);
    expect(touched.map((x) => [x.action, x.status])).toEqual([["review_pr", "queued"]]);
    expect(w.reviewOf("josh/fio", 8, merged)).toBeUndefined();
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual(["review_pr"]);
  });

  it("asks for a new review when the PR's own changes moved", async () => {
    const { jobs, w, r } = setup("@@ -10,2 +10,3 @@\n a\n+B\n c");
    const touched = await w.tick(dash([r]), 1000);
    expect(touched.map((x) => [x.action, x.status])).toEqual([["review_pr", "queued"]]);
    expect(w.reviewOf("josh/fio", 8, merged)).toBeUndefined();
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual(["review_pr"]);
  });
});

describe("passes", () => {
  const checker = {
    place: "local" as const,
    kinds: ["check", "claude-code", "codex"],
    credentials: ["gh", "claude", "codex"],
    repos: ["josh/fio"],
    max_jobs: 4,
    running: 0,
    cpus: 1,
    free_mb: 1,
    wait_ms: 0,
  };

  const issueIn = (number: number, ...areas: string[]) => ({
    number,
    title: "feat: scoped change",
    url: `u${number}`,
    author: "josh",
    labels: ["p1", "size/small", ...areas],
    linked_prs: [],
    updated_at: "",
  });

  it.each(["cold", "resident"] as const)(
    "admits one implementation per area while another area proceeds in %s mode",
    async (mode) => {
      const db = new DatabaseSync(":memory:");
      const jobs = new JobStore(db);
      const lanes = new Lanes(db);
      lanes.set("josh/fio", mode);
      const w = new Watch(db, jobs, "josh", { lanes });
      const r = repo("fio", {
        pulls: [],
        issues: [
          issueIn(1, "area/ui", "area/chat"),
          issueIn(2, "area/chat"),
          issueIn(3, "area/server"),
        ],
      });
      const first = await w.tick(dash([r]), 1000);
      expect(first.map((x) => x.number)).toEqual([1, 3]);
      const queued = jobs.list({ status: "queued" });
      const items = queued.flatMap((j) =>
        j.kind === "lane" ? (j.input.items as Record<string, unknown>[]) : [j.input],
      );
      expect(items.find((i) => i.number === 1)?.areas).toEqual(["area/ui", "area/chat"]);
      // The active implementation's issue can leave the limited dashboard snapshot.
      const later = repo("fio", { pulls: [], issues: [issueIn(2, "area/chat")] });
      expect(await w.tick(dash([later]), 2000)).toEqual([]);
      const active = jobs.claim("mac", { ...checker, kinds: [...checker.kinds, "lane"] });
      expect(active).toBeDefined();
      expect(await w.tick(dash([later]), 3000)).toEqual([]);
    },
  );

  it("waits for an open PR in the area while another area proceeds", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issues = [issueIn(1, "area/ui"), issueIn(2, "area/server")];
    const r = repo("fio", { pulls: [pull(9, { checks: "pending", labels: ["area/ui"] })], issues });
    expect((await w.tick(dash([r]), 1000)).map((x) => x.number)).toEqual([2]);
    expect(
      (await w.tick(dash([repo("fio", { pulls: [], issues })]), 2000)).map((x) => x.number),
    ).toEqual([1]);
  });

  it("keeps an approved implementation waiting until its area is free", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issue = { ...issueIn(1, "area/ui"), labels: ["p2", "size/small", "area/ui"] };
    const [proposal] = await w.tick(
      dash([
        repo("fio", {
          pulls: [pull(9, { checks: "pending", labels: ["area/ui"] })],
          issues: [issue],
        }),
      ]),
      1000,
    );
    expect(proposal?.status).toBe("proposed");
    expect(await w.approve(proposal?.id ?? "")).toMatchObject({
      status: "proposed",
      error: "waiting: area/ui held by #9",
    });
    expect(jobs.list()).toEqual([]);
    await w.tick(dash([repo("fio", { pulls: [], issues: [issue] })]), 2000);
    expect(await w.approve(proposal?.id ?? "")).toMatchObject({ status: "queued", error: null });
  });

  it("holds an area for an unlabeled PR through the issue that links to it", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    // fio's own PRs carry no labels; issue #1's area belongs to PR #9, which closes it.
    const linked = { ...issueIn(1, "area/ui"), linked_prs: [9] };
    const issues = [linked, issueIn(2, "area/ui"), issueIn(3, "area/server")];
    const r = repo("fio", { pulls: [pull(9, { checks: "pending" })], issues });
    expect((await w.tick(dash([r]), 1000)).map((x) => x.number)).toEqual([3]);
    const free = repo("fio", { pulls: [], issues: issues.slice(1) });
    expect((await w.tick(dash([free]), 2000)).map((x) => x.number)).toEqual([2]);
  });

  it("keeps an approval waiting, with the reason, while a job for its target is active", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const issue = { ...issueIn(1), labels: ["p2", "size/small"] };
    const [proposal] = await w.tick(dash([repo("fio", { pulls: [], issues: [issue] })]), 1000);
    expect(proposal?.status).toBe("proposed");
    // A retry or a chat-started job for the same issue, with no work row of its own.
    const other = jobs.enqueue({
      project: "josh/fio",
      kind: "claude-code",
      input: { repo: "josh/fio", prompt: "p", action: "implement_issue", number: 1 },
      needs: {},
    });
    expect(await w.approve(proposal?.id ?? "")).toMatchObject({
      status: "proposed",
      error: "waiting: a job for #1 is active",
    });
    jobs.cancel(other.id);
    expect(await w.approve(proposal?.id ?? "")).toMatchObject({ status: "queued", error: null });
  });

  it.each(["queued", "running"])("blocks another action while a retry is %s", async (status) => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const r = repo("fio", { pulls: [pull(1, { checks: "none" })], issues: [] });
    const [work] = await w.tick(dash([r]), 1000);
    const check = jobs.claim("mac", checker);
    expect(check?.id).toBe(work?.job_id);
    jobs.finish(check?.id ?? "", { error: "check failed" });
    const retry = jobs.retry(check?.id ?? "");
    expect(w.get(work?.id ?? "")?.status).toBe("failed");
    if (status === "running") expect(jobs.claim("mac", checker)?.id).toBe(retry.id);
    const changed = dash([repo("fio", { pulls: [pull(1, { checks: "failure" })], issues: [] })]);
    expect(await w.tick(changed, 2000)).toEqual([]);
    jobs.cancel(retry.id);
    expect((await w.tick(changed, 3000)).map((x) => x.action)).toEqual(["fix_checks"]);
  });

  it("moves two PRs in one repo in the same tick, and one PR never has two acts", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const conflicted = repo("fio", {
      pulls: [pull(1, { mergeable: "conflicting" }), pull(2, { checks: "failure" })],
      issues: [],
    });
    const first = await w.tick(dash([conflicted]), 1000);
    expect(first.map((x) => [x.action, x.number, x.status, x.pass])).toEqual([
      ["resolve_conflicts", 1, "queued", "timer"],
      ["fix_checks", 2, "queued", "timer"],
    ]);
    expect(jobs.list({ status: "queued" }).map((j) => j.input.pass)).toEqual(["timer", "timer"]);
    // PR 1's conflict job is still open, so its failing check waits for it.
    const moved = repo("fio", {
      pulls: [pull(1, { checks: "failure" }), pull(2, { checks: "failure" })],
      issues: [],
    });
    expect(await w.tick(dash([moved]), 2000)).toEqual([]);
  });

  it("caps the acts open at once per repo", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const w = new Watch(db, jobs, "josh");
    const r = repo("fio", {
      pulls: [1, 2, 3].map((n) => pull(n, { checks: "failure" })),
      issues: [],
    });
    const first = await w.tick(dash([r]), 1000);
    expect(first.map((x) => x.number)).toEqual([1, 2]);
    expect(await w.tick(dash([r]), 2000)).toEqual([]);
    const one = jobs.claim("mac", checker);
    jobs.finish(one?.id ?? "", { error: "could not" });
    // The freed slot takes one more act: the oldest PR without an open act goes first.
    const next = await w.tick(dash([r]), 3000);
    expect(next.filter((x) => x.status === "queued")).toHaveLength(1);
    expect(jobs.list({ status: "queued" }).length + jobs.list({ status: "running" }).length).toBe(
      2,
    );
  });

  it("queues the review once a check job finishes, in one pass for a burst of finishes", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const r = repo("fio", {
      pulls: [
        pull(5, { checks: "none", body: "Built by fio (claude-code)" }),
        pull(6, { checks: "none", body: "Built by fio (claude-code)" }),
      ],
      issues: [],
    });
    let refreshes = 0;
    const w = new Watch(db, jobs, "josh", {
      refresh: async () => {
        refreshes++;
        return dash([r]);
      },
      followUpMs: 60_000,
    });
    await w.tick(dash([r]), 1000);
    const checks = [jobs.claim("mac", checker), jobs.claim("mac", { ...checker, running: 1 })];
    expect(checks.map((j) => j?.kind)).toEqual(["check", "check"]);
    for (const j of checks)
      jobs.finish(j?.id ?? "", { result: JobResult.parse({ done: "CHECKS: pass" }) });
    const after = await w.flushFollowUps(3000);
    expect(refreshes).toBe(1);
    const ids = checks.map((j) => j?.id.slice(0, 8)).join(", ");
    expect(after.map((x) => [x.action, x.number, x.harness, x.pass])).toEqual([
      ["review_pr", 5, "codex", `after jobs ${ids}`],
      ["review_pr", 6, "codex", `after jobs ${ids}`],
    ]);
    // Nothing is left waiting: a second flush makes no pass.
    expect(await w.flushFollowUps(4000)).toEqual([]);
    expect(refreshes).toBe(1);
  });

  it("decides nothing in a follow-up pass while paused", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const r = repo("fio", {
      pulls: [pull(5, { checks: "none", body: "Built by fio (claude-code)" })],
      issues: [],
    });
    let paused = false;
    const w = new Watch(db, jobs, "josh", {
      refresh: async () => dash([r]),
      followUpMs: 60_000,
      paused: () => paused,
    });
    await w.tick(dash([r]), 1000);
    const check = jobs.claim("mac", checker);
    paused = true;
    jobs.finish(check?.id ?? "", { result: JobResult.parse({ done: "CHECKS: pass" }) });
    expect(await w.flushFollowUps(3000)).toEqual([]);
    expect(jobs.list({ status: "queued" })).toEqual([]);
  });

  it("runs the follow-up pass on its own once the window closes", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const r = repo("fio", { pulls: [pull(5, { checks: "none" })], issues: [] });
    let refreshes = 0;
    const w = new Watch(db, jobs, "josh", {
      refresh: async () => {
        refreshes++;
        return dash([r]);
      },
      followUpMs: 5,
    });
    await w.tick(dash([r]), 1000);
    const j = jobs.claim("mac", checker);
    jobs.finish(j?.id ?? "", { result: JobResult.parse({ done: "CHECKS: pass" }) });
    expect(refreshes).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(refreshes).toBe(1);
    expect(w.list().map((x) => [x.action, x.status])).toContainEqual(["review_pr", "queued"]);
  });

  it("never runs two passes at once", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const r = repo("fio", { pulls: [pull(5, { checks: "none" })], issues: [] });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = new Watch(db, jobs, "josh", {
      refresh: async () => {
        await gate;
        return dash([r]);
      },
      followUpMs: 60_000,
    });
    const passes = w as unknown as {
      pass: (...args: unknown[]) => Promise<unknown>;
    };
    const original = passes.pass.bind(w);
    let running = 0;
    let most = 0;
    passes.pass = async (...args) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await original(...args);
      } finally {
        running--;
      }
    };
    await w.tick(dash([r]), 1000);
    const j = jobs.claim("mac", checker);
    jobs.finish(j?.id ?? "", { result: JobResult.parse({ done: "CHECKS: pass" }) });
    const follow = w.flushFollowUps(2000);
    const tick = w.tick(dash([r]), 2000);
    // A tick asked for while one waits joins it.
    expect(w.tick(dash([r]), 2001)).toBe(tick);
    release();
    await Promise.all([follow, tick]);
    expect(most).toBe(1);
  });
});
