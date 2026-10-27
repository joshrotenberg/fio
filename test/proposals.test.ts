import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { renderSelf } from "../src/server/prompts.ts";
import { watchTools } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import type { Dashboard, IssueSummary } from "../src/shared/schema.ts";
import { FakeGitHub, pull, repo } from "./fakes.ts";

const now = Date.parse("2026-10-25T12:00:00Z");
const dash = (repos: Dashboard["repos"]): Dashboard => ({ repos, fetched_at: now, error: null });
const issue: IssueSummary = {
  number: 9,
  title: "feat: readable proposals",
  url: "https://github.com/josh/fio/issues/9",
  author: "ann",
  author_association: "FIRST_TIME_CONTRIBUTOR",
  labels: ["p2", "size/medium"],
  linked_prs: [],
  created_at: "2026-10-23T12:00:00Z",
  updated_at: "2026-10-24T12:00:00Z",
};
function setup() {
  const db = new DatabaseSync(":memory:");
  const jobs = new JobStore(db);
  const watch = new Watch(db, jobs, "josh");
  return { db, jobs, watch };
}
function review(db: DatabaseSync, sha: string, verdict = "approve") {
  db.prepare(
    "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES ('josh/fio', 7, ?, 'codex', ?, 'review-job', ?)",
  ).run(sha, verdict, now - 1000);
}

describe("proposal decision snapshots", () => {
  it("persists full guidance for list_work and keeps the prompt compact", async () => {
    const { db, jobs, watch } = setup();
    review(db, "sha7");
    const pr = pull(7, {
      files: ["src/app.ts"],
      changed_files: 1,
      linked_issues: [9],
      created_at: issue.created_at,
    });
    const state = dash([
      repo("fio", { private: false, merge_methods: ["merge", "rebase"], pulls: [pr] }),
    ]);
    await watch.tick(state, now);
    const work = watch.proposals()[0];
    expect(work?.context).toMatchObject({
      sha: "sha7",
      observed_at: now,
      waiting: "This repo is public, so fio asks before it can merge this PR.",
      recommendation: { choice: "approve" },
    });
    expect(work?.context?.approve).toContain("a merge commit (squash is off on this repo)");
    expect(work?.context?.dismiss).toContain("a week");
    expect(work?.context?.facts.join("\n")).toContain("approve by codex");
    expect(work?.context?.facts.join("\n")).toContain("josh/fio#9");
    expect(work?.context?.facts.join("\n")).toContain("2 days old");
    const restored = new Watch(db, jobs, "josh");
    expect(restored.proposals()[0]?.context).toEqual(work?.context);
    const tools = watchTools(restored, new DashboardCache(new FakeGitHub(), () => []));
    const tool = tools.find((t) => t.spec.name === "list_work");
    if (!tool) throw new Error("list_work missing");
    const [listed] = JSON.parse(await tool.run({}));
    expect(listed.context).toEqual(work?.context);
    expect(listed.reason).toEqual(work?.context?.waiting);
    const prompt = renderSelf({
      architecture: "fio",
      kinds: [],
      harnesses: [],
      failed: [],
      proposals: [listed],
    });
    expect(prompt).toContain(listed.id.slice(0, 8));
    expect(prompt).toContain(listed.context.summary);
    expect(prompt).toContain(listed.context.waiting);
    expect(prompt).toContain(listed.context.recommendation.text);
    expect(prompt).toContain("list_work for full evidence and choice effects");
    for (const fact of listed.context.facts) expect(prompt).not.toContain(fact);
    expect(prompt).not.toContain(String(listed.context.observed_at));
    expect(prompt).not.toContain(listed.context.approve);
    db.close();
  });

  it("shows issue labels, contributor identity, and earlier jobs, then refreshes an open card", async () => {
    const { db, jobs, watch } = setup();
    const job = jobs.enqueue({
      project: "josh/fio",
      kind: "codex",
      input: { action: "implement_issue", number: 9 },
      needs: {},
    });
    db.prepare("UPDATE jobs SET status = 'failed', error = 'check failed' WHERE id = ?").run(
      job.id,
    );
    const state = dash([repo("fio", { issues: [issue] })]);
    await watch.tick(state, now);
    const work = watch.proposals()[0];
    expect(work?.context?.summary).toContain("contributor (first time contributor)");
    expect(work?.context?.summary).toContain("p2, size/medium");
    expect(work?.context?.facts.join("\n")).toContain("codex implement_issue failed: check failed");
    expect(work?.context?.approve).toContain("selected on approval");
    const target = state.repos[0];
    if (!target) throw new Error("repo missing");
    target.issues[0] = {
      ...issue,
      title: "feat: updated title",
      author: "josh",
      labels: ["p3"],
    };
    await watch.tick(state, now + 1000);
    const refreshed = watch.proposals()[0];
    expect(refreshed?.id).toBe(work?.id);
    expect(refreshed?.title).toBe("feat: updated title");
    expect(refreshed?.context?.summary).toContain("p3");
    expect(refreshed?.context?.waiting).toContain("fio will not start it on its own");
    expect(refreshed?.context?.observed_at).toBe(now + 1000);
    db.close();
  });

  it("retires the card and queues the work when relabelling makes it an act", async () => {
    // Per-repo rules (#129) re-decide open proposals: an issue relabelled to p1 and a small
    // size is one fio may start on its own, so the card goes and the job is queued.
    const { db, jobs, watch } = setup();
    const target = repo("fio", { issues: [{ ...issue, author: "josh", labels: ["p3"] }] });
    await watch.tick(dash([target]), now);
    const original = watch.proposals()[0];
    if (!original) throw new Error("proposal missing");
    target.issues[0] = { ...issue, author: "josh", labels: ["p1", "size/small"] };
    await watch.tick(dash([target]), now + 1000);
    const retired = new Watch(db, jobs, "josh").get(original.id);
    expect(retired?.status).toBe("stale");
    expect(retired?.error).toContain("re-decided: act");
    expect(watch.proposals()).toEqual([]);
    expect(jobs.list().map((j) => [j.input.action, j.input.number])).toEqual([
      ["implement_issue", issue.number],
    ]);
    db.close();
  });

  it.each([{ labels: ["blocked"], verdict: "skip", rule: "blocked-label" }])(
    "preserves the ask reason when relabelling changes the decision to $verdict",
    async ({ labels, verdict, rule }) => {
      const { db, jobs, watch } = setup();
      const target = repo("fio", { issues: [{ ...issue, author: "josh", labels: ["p3"] }] });
      await watch.tick(dash([target]), now);
      const original = watch.proposals()[0];
      if (!original) throw new Error("proposal missing");
      expect(original.rule).toBe("unscoped");
      target.issues[0] = { ...issue, author: "josh", title: "feat: relabelled issue", labels };
      await watch.tick(dash([target]), now + 1000);
      expect(watch.last?.candidates[0]?.decision).toMatchObject({ verdict, rule });
      const refreshed = new Watch(db, jobs, "josh").get(original.id);
      expect(refreshed).toMatchObject({
        status: "proposed",
        verdict: "ask",
        reason: original.reason,
        rule: original.rule,
        title: "feat: relabelled issue",
        context: { waiting: original.context?.waiting, observed_at: now + 1000 },
      });
      expect(refreshed?.context?.summary).toContain(labels.join(", "));
      expect(jobs.list()).toHaveLength(0);
      const tools = watchTools(watch, new DashboardCache(new FakeGitHub(), () => []));
      const tool = tools.find((t) => t.spec.name === "list_work");
      if (!tool) throw new Error("list_work missing");
      const [listed] = JSON.parse(await tool.run({}));
      expect(listed.reason).toBe(original.context?.waiting);
      expect(listed.context).toEqual(refreshed?.context);
      db.close();
    },
  );

  it("omits approval guidance from queued, skipped, and dismissed work, including legacy rows", async () => {
    const { db, watch } = setup();
    const target = repo("fio", {
      issues: [
        { ...issue, number: 1, author: "josh", labels: ["p1", "size/small"] },
        { ...issue, number: 2, labels: ["blocked"] },
        { ...issue, number: 3 },
      ],
    });
    await watch.tick(dash([target]), now);
    const proposed = watch.proposals()[0];
    if (!proposed) throw new Error("proposal missing");
    expect(watch.list().find((w) => w.status === "queued")?.context).toBeUndefined();
    expect(watch.list().find((w) => w.status === "skipped")?.context).toBeUndefined();
    expect(db.prepare("SELECT context FROM work WHERE status != 'proposed'").all()).toEqual([
      { context: null },
      { context: null },
    ]);
    // Older versions stored guidance on non-proposals too. Do not expose it through list_work.
    db.prepare("UPDATE work SET context = ? WHERE status = 'skipped'").run(
      JSON.stringify(proposed.context),
    );
    await watch.dismiss(proposed.id);
    const tools = watchTools(watch, new DashboardCache(new FakeGitHub(), () => []));
    const tool = tools.find((t) => t.spec.name === "list_work");
    if (!tool) throw new Error("list_work missing");
    const listed = JSON.parse(await tool.run({}));
    expect(listed.map((w: { status: string }) => w.status).sort()).toEqual([
      "dismissed",
      "queued",
      "skipped",
    ]);
    for (const row of listed) expect(row.context).toBeUndefined();
    // Fallback guidance is also limited to proposed rows.
    db.exec("UPDATE work SET context = NULL");
    for (const row of watch.list()) expect(row.context).toBeUndefined();
    db.close();
  });

  it("does not reuse an approval from an older head and explains the review harness", async () => {
    const { db, watch } = setup();
    review(db, "old-head");
    await watch.tick(
      dash([
        repo("fio", {
          pulls: [
            pull(7, {
              title: "chore(deps): bump dependencies",
              // A bot that is not a dependency bot, so the PR keeps the review path (#138).
              author: "github-actions[bot]",
              author_type: "Bot",
              body: "Built by fio (claude-code)",
              files: ["package.json"],
              head_sha: "new-head",
            }),
          ],
        }),
      ]),
      now,
    );
    const work = watch.proposals()[0];
    expect(work?.action).toBe("review_pr");
    expect(work?.context?.summary).toContain("Dependency bump by github-actions[bot] (bot)");
    expect(work?.context?.facts.join("\n")).toContain("fio review on this head: not recorded");
    expect(work?.context?.approve).toContain("codex");
    expect(work?.context?.recommendation).toBeNull();
    db.close();
  });

  it("retires a pinned merge and replaces its recommendation with current-head evidence", async () => {
    const { db, watch } = setup();
    review(db, "sha7");
    const state = dash([repo("fio", { private: false, pulls: [pull(7)] })]);
    await watch.tick(state, now);
    const merge = watch.proposals()[0];
    const target = state.repos[0];
    if (!target || !merge) throw new Error("merge missing");
    target.pulls[0] = pull(7, { head_sha: "new-head", mergeable: "conflicting" });
    await watch.tick(state, now + 1000);
    expect(watch.get(merge.id)?.status).toBe("stale");
    const fix = watch.proposals()[0];
    expect(fix?.action).toBe("resolve_conflicts");
    expect(fix?.context?.recommendation).toEqual({
      text: "Resolve conflicts before merging.",
      choice: "approve",
    });
    expect(fix?.context?.sha).toBe("new-head");
    db.close();
  });

  it("includes fio checks and related releases, and never recommends a blocked release merge", () => {
    const { db, watch } = setup();
    review(db, "sha7");
    db.prepare(
      "INSERT INTO checks (repo, number, sha, result, job_id, at) VALUES ('josh/fio', 7, 'sha7', 'pass', 'checks-job', ?)",
    ).run(now);
    const release = pull(8, {
      kind: "release",
      release: {
        tool: "release-plz",
        versions: [],
        changelog: "",
        ships: [],
        checks: [],
        pending: [],
        error: null,
      },
    });
    db.prepare(
      "INSERT INTO release_checks (repo, number, sha, base, result, summary, job_id, at) VALUES ('josh/fio', 8, 'sha8', '', 'pass', 'RELEASE: pass', 'release-job', ?)",
    ).run(now);
    const candidates = watch.preview(
      dash([
        repo("fio", {
          private: false,
          pulls: [pull(7, { checks: "none" }), release],
          issues: [issue],
        }),
      ]),
      now,
    );
    expect(candidates.find((c) => c.action === "implement_issue")?.context?.related).toEqual([]);
    const merge = candidates.find((c) => c.number === 7);
    expect(merge?.context?.facts.join("\n")).toContain("fio checks on this head: pass");
    expect(merge?.context?.related).toEqual([expect.objectContaining({ ref: "josh/fio#8" })]);
    const releaseMerge = candidates.find((c) => c.number === 8);
    expect(releaseMerge?.release?.pending).toHaveLength(1);
    expect(releaseMerge?.context?.recommendation?.choice).toBeNull();
    expect(releaseMerge?.context?.recommendation?.text).toContain("regenerate");
    db.close();
  });

  it("refreshes a review proposal to the new head before approval", async () => {
    const { db, jobs, watch } = setup();
    const target = repo("fio", {
      pulls: [pull(7, { files: ["package.json"], body: "Built by fio (claude-code)" })],
    });
    await watch.tick(dash([target]), now);
    const work = watch.proposals()[0];
    target.pulls[0] = pull(7, {
      files: ["package.json"],
      head_sha: "next-head",
      body: "Built by fio (claude-code)",
    });
    await watch.tick(dash([target]), now + 1000);
    const refreshed = watch.get(work?.id ?? "");
    expect(refreshed?.sha).toBe("next-head");
    expect(refreshed?.context?.sha).toBe("next-head");
    const approved = await watch.approve(work?.id ?? "");
    expect(jobs.get(approved?.job_id ?? "")?.input.sha).toBe("next-head");
    db.close();
  });

  it("uses fresh conflict evidence in the replacement card without extra fact lookups", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/pulls/7": {
        state: "open",
        merged: false,
        mergeable: false,
        mergeable_state: "dirty",
        head: { sha: "sha7" },
      },
    });
    const watch = new Watch(db, jobs, "josh", { github: gh, actions: new ActionStore(db) });
    review(db, "sha7");
    await watch.tick(dash([repo("fio", { private: false, pulls: [pull(7)] })]), now);
    const fix = watch.proposals()[0];
    expect(fix?.action).toBe("resolve_conflicts");
    expect(fix?.context?.summary).toContain("conflicting");
    expect(fix?.context?.recommendation?.text).toBe("Resolve conflicts before merging.");
    expect(gh.calls).toEqual(["rest /repos/josh/fio/pulls/7"]);
    db.close();
  });

  it("upgrades old proposal rows and keeps their fallback readable without another tick", async () => {
    const { db, jobs, watch } = setup();
    // Josh's own issue, so being public is the only reason to ask.
    await watch.tick(
      dash([repo("fio", { private: false, issues: [{ ...issue, author: "josh" }] })]),
      now,
    );
    db.exec("ALTER TABLE work DROP COLUMN context");
    const restored = new Watch(db, jobs, "josh");
    expect(restored.proposals()[0]?.context).toMatchObject({
      summary: "Target facts will refresh on the next watch tick.",
      waiting: "This repo is public, so fio asks before it can implement this issue.",
    });
    db.close();
  });
});
