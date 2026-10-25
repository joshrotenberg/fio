import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { DashboardCache } from "../src/server/github.ts";
import { healthChecks } from "../src/server/health.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RepoList } from "../src/server/repos.ts";
import {
  actionTools,
  githubTools,
  jobTools,
  type Tool,
  watchTools,
  writeTools,
} from "../src/server/tools.ts";
import type { Check, Review } from "../src/server/watch.ts";
import { Watch } from "../src/server/watch.ts";
import { performWrite } from "../src/server/writes.ts";
import type { WorkerClaim } from "../src/shared/jobs.ts";
import { FakeGitHub, pull, repo } from "./fakes.ts";

/** FakeGitHub that also keeps the query parameters of each read. */
class ParamGitHub extends FakeGitHub {
  params: Record<string, Record<string, string | number>> = {};
  override async rest<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    this.params[path] = params;
    return super.rest<T>(path);
  }
}

const run = async (tools: Tool[], name: string, input: unknown) => {
  const t = tools.find((x) => x.spec.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return JSON.parse(await t.run(input));
};

const mac: WorkerClaim = {
  place: "local",
  kinds: ["shell", "claude-code", "codex"],
  credentials: ["gh", "claude"],
  repos: ["josh/fio"],
  tools: ["node"],
  max_jobs: 2,
  running: 0,
  cpus: 8,
  free_mb: 4096,
  wait_ms: 0,
};

const report = (extra: Record<string, unknown> = {}) => ({
  done: "did it",
  next: "",
  blockers: "",
  decisions: "",
  snippet: "",
  attention: [],
  artifacts: { commits: [], prs: [], files: [] },
  ...extra,
});

describe("GitHub read tools", () => {
  const setup = (own: Parameters<typeof githubTools>[2] = {}) => {
    const gh = new ParamGitHub();
    return { gh, tools: githubTools(gh, new DashboardCache(gh, () => []), own) };
  };

  it("lists closed issues and searches with a query", async () => {
    const { gh, tools } = setup();
    const row = (n: number, extra = {}) => ({
      number: n,
      title: `t${n}`,
      state: "closed",
      labels: [{ name: "p2" }],
      user: { login: "josh" },
      updated_at: "2026-10-20T00:00:00Z",
      html_url: `https://github.com/josh/fio/issues/${n}`,
      ...extra,
    });
    gh.setRest("/repos/josh/fio/issues", [row(1), row(2, { pull_request: {} })]);
    const closed = await run(tools, "list_issues", { repo: "josh/fio", state: "closed" });
    expect(closed).toEqual([
      expect.objectContaining({ repo: "josh/fio", number: 1, kind: "issue" }),
    ]);
    expect(gh.params["/repos/josh/fio/issues"]).toMatchObject({ state: "closed" });

    gh.setRest("/search/issues", { items: [row(3), row(4, { pull_request: {} })] });
    const found = await run(tools, "list_issues", {
      repo: "josh/fio",
      state: "all",
      query: "merge gate",
      labels: "p2",
      include_pulls: true,
    });
    expect(found.map((r: { kind: string }) => r.kind)).toEqual(["issue", "pull"]);
    expect(gh.params["/search/issues"]?.q).toBe('merge gate repo:josh/fio label:"p2"');
  });

  it("returns the conversation with an issue", async () => {
    const { tools, gh } = setup();
    gh.setRest("/repos/josh/fio/issues/7", {
      number: 7,
      title: "feat: x",
      state: "open",
      labels: [],
      user: { login: "josh" },
      updated_at: "",
      comments: 2,
      body: "the body",
      html_url: "https://github.com/josh/fio/issues/7",
    });
    gh.setRest("/repos/josh/fio/issues/7/comments", [
      { user: { login: "a" }, body: "first", created_at: "t1", html_url: "u1" },
      { user: { login: "b" }, body: "x".repeat(3000), created_at: "t2", html_url: "u2" },
    ]);
    const r = await run(tools, "get_issue", { repo: "josh/fio", number: 7 });
    expect(r).toMatchObject({ repo: "josh/fio", number: 7, title: "feat: x", comments: 2 });
    expect(r.thread[0]).toEqual({ author: "a", at: "t1", url: "u1", body: "first" });
    expect(r.thread[1].body).toMatch(/\(clipped\)$/);
  });

  it("caps a pull request's diff and reads one file", async () => {
    const { tools, gh } = setup();
    gh.setRest("/repos/josh/fio/pulls/5/files", [
      {
        filename: "a.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "a".repeat(15_000),
      },
      { filename: "b.ts", status: "added", additions: 1, deletions: 0, patch: "b".repeat(15_000) },
      { filename: "logo.png", status: "added", additions: 0, deletions: 0 },
    ]);
    const all = await run(tools, "get_pull_diff", { repo: "josh/fio", number: 5 });
    expect(all.truncated).toBe(true);
    expect(all.files[1].patch).toHaveLength(5_000);
    expect(all.files[2].patch).toBe("(no patch from GitHub)");
    const one = await run(tools, "get_pull_diff", { repo: "josh/fio", number: 5, path: "b.ts" });
    expect(one).toMatchObject({ truncated: false, files: [{ file: "b.ts" }] });
    await expect(
      run(tools, "get_pull_diff", { repo: "josh/fio", number: 5, path: "c.ts" }),
    ).rejects.toThrow(/does not change c.ts/);
  });

  it("joins GitHub reviews with fio's own verdicts per head", async () => {
    const reviews: Review[] = [
      {
        repo: "josh/fio",
        number: 5,
        sha: "new",
        harness: "codex",
        verdict: "approve",
        job_id: "j2",
        at: 2,
      },
      {
        repo: "josh/fio",
        number: 5,
        sha: "old",
        harness: "codex",
        verdict: "changes",
        job_id: "j1",
        at: 1,
      },
    ];
    const { tools, gh } = setup({ watch: { reviewsFor: () => reviews, checksAt: () => [] } });
    gh.setRest("/repos/josh/fio/pulls/5", { title: "feat: y", head: { sha: "new" } });
    gh.setRest("/repos/josh/fio/pulls/5/reviews", [
      {
        id: 1,
        user: { login: "r" },
        state: "COMMENTED",
        body: "hm",
        commit_id: "old",
        html_url: "u",
      },
    ]);
    gh.setRest("/repos/josh/fio/pulls/5/comments", [
      {
        id: 2,
        user: { login: "r" },
        path: "a.ts",
        line: 3,
        body: "nit",
        commit_id: "old",
        html_url: "u",
      },
    ]);
    const r = await run(tools, "get_pull_reviews", { repo: "josh/fio", number: 5 });
    expect(r).toMatchObject({ repo: "josh/fio", number: 5, title: "feat: y", head: "new" });
    expect(r.reviews[0]).toMatchObject({ state: "COMMENTED", current: false });
    expect(r.comments[0]).toMatchObject({ path: "a.ts", line: 3, current: false });
    expect(r.fio.map((x: { verdict: string; current: boolean }) => [x.verdict, x.current])).toEqual(
      [
        ["approve", true],
        ["changes", false],
      ],
    );
  });

  it("reads checks on a ref with fio's own failing output", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    const j = jobs.enqueue({ project: "josh/fio", kind: "check", input: {}, needs: {} });
    jobs.claim("mac", { ...mac, kinds: ["check"] });
    jobs.finish(j.id, {
      result: report({ done: "CHECKS: fail\n`npm test` exited 1", blockers: "1 test failed" }),
    });
    const checks: Check[] = [
      { repo: "josh/fio", number: 5, sha: "abc", result: "fail", job_id: j.id, at: 1 },
    ];
    const { tools, gh } = setup({ watch: { reviewsFor: () => [], checksAt: () => checks }, jobs });
    gh.setRest("/repos/josh/fio/commits/feat/x", { sha: "abc" });
    gh.setRest("/repos/josh/fio/commits/abc/check-runs", {
      check_runs: [
        {
          name: "ci",
          status: "completed",
          conclusion: "failure",
          html_url: "u",
          output: { title: "1 failed" },
        },
      ],
    });
    gh.setRest("/repos/josh/fio/commits/abc/status", { state: "pending", statuses: [] });
    const r = await run(tools, "get_checks", { repo: "josh/fio", ref: "feat/x" });
    expect(r).toMatchObject({ repo: "josh/fio", ref: "feat/x", sha: "abc", status: "pending" });
    expect(r.runs[0]).toMatchObject({ name: "ci", conclusion: "failure", title: "1 failed" });
    expect(r.fio[0]).toMatchObject({ number: 5, result: "fail", output: "1 test failed" });
  });

  it("reads a file, a directory, and code search results", async () => {
    const { tools, gh } = setup();
    gh.setRest("/repos/josh/fio/contents/src/a%20b.ts", {
      type: "file",
      name: "a b.ts",
      path: "src/a b.ts",
      size: 5,
      sha: "s",
      html_url: "u",
      encoding: "base64",
      content: Buffer.from("hello").toString("base64"),
    });
    const f = await run(tools, "read_file", { repo: "josh/fio", path: "/src/a b.ts", ref: "dev" });
    expect(f).toMatchObject({
      repo: "josh/fio",
      path: "src/a b.ts",
      type: "file",
      content: "hello",
    });
    expect(gh.params["/repos/josh/fio/contents/src/a%20b.ts"]).toEqual({ ref: "dev" });

    gh.setRest("/repos/josh/fio/contents", [
      { type: "dir", name: "src", path: "src", size: 0, sha: "d", html_url: "u" },
    ]);
    const d = await run(tools, "read_file", { repo: "josh/fio" });
    expect(d).toMatchObject({ type: "dir", entries: [{ name: "src", type: "dir" }] });

    gh.setRest("/search/code", { total_count: 1, items: [{ path: "src/x.ts", html_url: "u" }] });
    const s = await run(tools, "search_code", { repo: "josh/fio", query: "mergeGate" });
    expect(s).toMatchObject({ total: 1, files: [{ path: "src/x.ts" }] });
    expect(gh.params["/search/code"]?.q).toBe("mergeGate repo:josh/fio");
  });

  it("lists commits, releases, and tags", async () => {
    const { tools, gh } = setup();
    gh.setRest("/repos/josh/fio/commits", [
      {
        sha: "abc",
        html_url: "u",
        commit: { message: "fix: a\n\nbody", author: { name: "Josh", date: "d" } },
        author: { login: "josh" },
      },
    ]);
    const c = await run(tools, "list_commits", { repo: "josh/fio", ref: "dev" });
    expect(c).toEqual([
      { repo: "josh/fio", sha: "abc", subject: "fix: a", author: "josh", at: "d", url: "u" },
    ]);
    expect(gh.params["/repos/josh/fio/commits"]).toMatchObject({ sha: "dev" });

    gh.setRest("/repos/josh/fio/releases", [
      {
        tag_name: "v1",
        name: null,
        draft: false,
        prerelease: false,
        published_at: "p",
        html_url: "u",
      },
    ]);
    gh.setRest("/repos/josh/fio/tags", [{ name: "v1", commit: { sha: "abc" } }]);
    const r = await run(tools, "list_releases", { repo: "josh/fio" });
    expect(r).toMatchObject({
      releases: [{ tag: "v1", name: "" }],
      tags: [{ name: "v1", sha: "abc" }],
    });
  });
});

describe("job tools", () => {
  it("keeps the profile on an enqueued job", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    const j = await run(jobTools(jobs), "enqueue_job", {
      project: "josh/fio",
      kind: "codex",
      input: { prompt: "x" },
      profile: { tier: "cheap" },
    });
    expect(jobs.get(j.id)?.input).toEqual({ prompt: "x", profile: { tier: "cheap" } });
  });

  it("reads a job's events from the tail, by type", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    jobs.addEvents(
      j.id,
      Array.from({ length: 10 }, (_, i) => ({
        type: "text" as const,
        text: `line ${i}`,
        data: {},
      })),
    );
    jobs.addEvents(j.id, [{ type: "status", text: "npm test", data: {} }]);
    const r = await run(jobTools(jobs), "job_events", {
      id: j.id.slice(0, 8),
      tail: 3,
      type: "text",
    });
    expect(r).toMatchObject({ id: j.id, kind: "shell", total: 10 });
    expect(r.events.map((e: { text: string }) => e.text)).toEqual(["line 7", "line 8", "line 9"]);
  });

  it("answers an attention item with one of its options", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    jobs.claim("mac", mac);
    jobs.finish(j.id, {
      result: report({
        attention: [
          { id: "a-1", kind: "choice", text: "Which?", options: ["Left", "Right"], answer: null },
          { id: "a-2", kind: "question", text: "Why?", options: [], answer: null },
        ],
      }),
    });
    const tools = jobTools(jobs);
    await expect(
      run(tools, "answer_attention", { job: j.id, item: "a-1", answer: "up" }),
    ).rejects.toThrow(/takes one of: Left, Right/);
    const r = await run(tools, "answer_attention", { job: j.id, item: "a-1", answer: "right" });
    expect(r).toMatchObject({
      job: j.id,
      project: "josh/fio",
      item: { id: "a-1", answer: "Right" },
    });
    await run(tools, "answer_attention", { job: j.id, item: "a-2", answer: "because" });
    expect(jobs.get(j.id)?.result?.attention.map((a) => a.answer)).toEqual(["Right", "because"]);
    await expect(
      run(tools, "answer_attention", { job: j.id, item: "a-2", answer: "again" }),
    ).rejects.toThrow(/already answered/);
    expect(jobs.openAttention()).toEqual([]);
  });

  it("lists workers with what they declare and whether they are live", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    jobs.touch("mac", mac);
    jobs.touch("old", { ...mac, place: "sprite" }, Date.now() - 3600_000);
    const r = await run(jobTools(jobs), "list_workers", {});
    expect(r.live).toEqual(["mac"]);
    expect(r.workers).toEqual([
      expect.objectContaining({
        id: "mac",
        state: "idle",
        credentials: ["gh", "claude"],
        tools: ["node"],
      }),
      expect.objectContaining({ id: "old", state: "offline", place: "sprite" }),
    ]);
  });

  it("reports jobs and tokens for a month", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"));
    const oct = Date.UTC(2026, 9, 5);
    const sep = Date.UTC(2026, 8, 5);
    const a = jobs.enqueue({ project: "p", kind: "claude-code", input: {}, needs: {} }, oct);
    const b = jobs.enqueue({ project: "p", kind: "codex", input: {}, needs: {} }, oct);
    jobs.enqueue({ project: "p", kind: "codex", input: {}, needs: {} }, sep);
    const usage = (provider: string, model: string, n: number) => ({
      type: "usage" as const,
      text: "",
      data: { provider, model, input_tokens: n, output_tokens: n / 10 },
    });
    jobs.addEvents(
      a.id,
      [usage("claude-code", "opus", 100), usage("claude-code", "opus", 50)],
      oct,
    );
    jobs.addEvents(b.id, [usage("codex", "default", 30)], oct);
    jobs.addEvents(b.id, [usage("codex", "default", 1000)], sep);
    const r = await run(jobTools(jobs), "usage", { month: "2026-10" });
    expect(r).toEqual({
      month: "2026-10",
      jobs_by_harness: { "claude-code": 1, codex: 1 },
      tokens: [
        { provider: "claude-code", model: "opus", jobs: 1, input_tokens: 150, output_tokens: 15 },
        { provider: "codex", model: "default", jobs: 1, input_tokens: 30, output_tokens: 3 },
      ],
    });
  });
});

describe("job writes behind a card", () => {
  const setup = () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const actions = new ActionStore(db);
    const gh = new FakeGitHub();
    const proposed: string[] = [];
    const tools = writeTools(actions, gh, new RepoList(db), jobs, (id) => proposed.push(id));
    return { jobs, actions, gh, tools, proposed };
  };

  it("cancels a queued job only on confirmation", async () => {
    const { jobs, actions, gh, tools, proposed } = setup();
    const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    const r = await run(tools, "cancel_job", { id: j.id.slice(0, 8) });
    expect(r.status).toBe("awaiting confirmation");
    expect(proposed).toEqual([r.proposed]);
    expect(jobs.get(j.id)?.status).toBe("queued");
    const a = await actions.confirm(r.proposed, (x) => performWrite(gh, x, undefined, jobs));
    expect(a).toMatchObject({ status: "done", result: { id: j.id, status: "cancelled" } });
    expect(jobs.get(j.id)?.status).toBe("cancelled");
    await expect(run(tools, "cancel_job", { id: j.id })).rejects.toThrow(/is cancelled/);
  });

  it("retries a failed agent job on the other harness with a profile", async () => {
    const { jobs, actions, gh, tools } = setup();
    const j = jobs.enqueue({
      project: "josh/fio",
      kind: "claude-code",
      input: { prompt: "do it", profile: { tier: "mid", effort: "medium" } },
      needs: { repos: ["josh/fio"] },
    });
    await expect(run(tools, "retry_job", { id: j.id })).rejects.toThrow(/is queued/);
    jobs.claim("mac", mac);
    jobs.finish(j.id, { error: "boom" });
    const r = await run(tools, "retry_job", {
      id: j.id,
      harness: "codex",
      profile: { effort: "high" },
    });
    expect(actions.get(r.proposed)?.summary).toMatch(/on codex with/);
    const a = await actions.confirm(r.proposed, (x) => performWrite(gh, x, undefined, jobs));
    const next = jobs.get(String(a?.result?.id));
    expect(next).toMatchObject({
      kind: "codex",
      harness: "codex",
      status: "queued",
      needs: { repos: ["josh/fio"] },
      input: { prompt: "do it", profile: { tier: "mid", effort: "high" } },
    });
    expect(a?.result?.retry_of).toBe(j.id);
  });

  it("does not change the harness of a job that has none", async () => {
    const { jobs, tools } = setup();
    const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    jobs.cancel(j.id);
    await expect(run(tools, "retry_job", { id: j.id, harness: "codex" })).rejects.toThrow(
      /no harness/,
    );
  });
});

describe("action tools", () => {
  it("confirms a card from an earlier turn and refuses one from this turn", async () => {
    const actions = new ActionStore(new DatabaseSync(":memory:"));
    const earlier = actions.propose(
      "comment_on_issue",
      { repo: "josh/fio", number: 1, body: "hi" },
      "Comment",
    );
    const now = actions.propose(
      "comment_on_issue",
      { repo: "josh/fio", number: 2, body: "hi" },
      "Comment",
    );
    const confirmed: string[] = [];
    const tools = actionTools(
      actions,
      (id) =>
        actions.confirm(id, async () => {
          confirmed.push(id);
          return { url: "https://github.com/josh/fio/issues/1#c1" };
        }),
      new Set([now.id]),
    );
    await expect(run(tools, "confirm_action", { id: now.id })).rejects.toThrow(/in this reply/);
    const r = await run(tools, "confirm_action", { id: earlier.id.slice(0, 8) });
    expect(r).toMatchObject({
      id: earlier.id,
      status: "done",
      note: "Commented: https://github.com/josh/fio/issues/1#c1",
    });
    expect(confirmed).toEqual([earlier.id]);
    await expect(run(tools, "confirm_action", { id: earlier.id })).rejects.toThrow(/already done/);
    const d = await run(tools, "dismiss_action", { id: now.id });
    expect(d).toMatchObject({ id: now.id, status: "dismissed" });
  });
});

describe("run_watch and health", () => {
  it("shows the plan without queuing anything when dry", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const watch = new Watch(db, jobs, "josh");
    const gh = new FakeGitHub([repo("fio", { pulls: [pull(3, { checks: "failure" })] })]);
    const tools = watchTools(watch, new DashboardCache(gh, () => ["josh/fio"]));
    const r = await run(tools, "run_watch", {});
    expect(r.dry).toBe(true);
    expect(r.candidates).toContainEqual(
      expect.objectContaining({
        repo: "josh/fio",
        action: "fix_checks",
        number: 3,
        verdict: expect.any(String),
      }),
    );
    expect(r.touched).toEqual([]);
    expect(jobs.list()).toEqual([]);
    const ticked = await run(tools, "run_watch", { dry: false });
    expect(ticked.touched.length).toBeGreaterThan(0);
  });

  it("reports the capo-side health checks", () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const watch = new Watch(db, jobs, "josh");
    const actions = new ActionStore(db);
    const now = Date.now();
    jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: {} }, now - 3600_000);
    actions.propose("add_repo", { repo: "josh/x" }, "Add", now - 60_000);
    const checks = healthChecks(
      {
        capo: { provider: "fake", model: "fake-1" },
        messages: 4,
        watch,
        jobs,
        actions,
        tickLimitMin: 25,
        queueLimitMin: 30,
      },
      now,
    );
    expect(checks.map((c) => [c.check, c.level])).toEqual([
      ["capo", "ok"],
      ["watch", "warn"],
      ["workers", "fail"],
      ["queue", "warn"],
      ["failures", "ok"],
      ["proposals", "ok"],
    ]);
    expect(checks.at(-1)?.message).toMatch(/0 watch proposal\(s\) and 1 write card\(s\)/);
  });
});

describe("watch ticks", () => {
  it("joins a tick in flight instead of running a second pass", async () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const watch = new Watch(db, jobs, "josh");
    const gh = new FakeGitHub([repo("fio", { pulls: [pull(3, { checks: "failure" })] })]);
    const d = await new DashboardCache(gh, () => ["josh/fio"]).get();
    const [a, b] = await Promise.all([watch.tick(d), watch.tick(d)]);
    expect(b).toBe(a);
    expect(jobs.list()).toHaveLength(1);
  });
});
