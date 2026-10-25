import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { Watch } from "../src/server/watch.ts";
import type { JobKind } from "../src/worker/kinds/types.ts";
import { runWorker, type WorkerConfig } from "../src/worker/worker.ts";
import { done, FakeGitHub, FakeProvider, text } from "./fakes.ts";

const echo: JobKind = {
  name: "echo",
  async run(input, ctx) {
    ctx.emit({ type: "progress", text: `echoing ${input.what}`, data: {} });
    if (input.what === "fail") throw new Error("asked to fail");
    return {
      done: `echoed ${input.what}`,
      next: "",
      blockers: "",
      decisions: "",
      snippet: String(input.what),
      attention: input.ask
        ? [{ kind: "approval", text: "ok?", options: ["yes", "no"], recommended: "yes" }]
        : [],
    };
  },
};

function harness() {
  const store = new Store(":memory:");
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const actions = new ActionStore(store.db);
  const records = new RecordStore(store.db);
  const github = new FakeGitHub([]);
  const app = createApp(store, {
    token: "t",
    capo: new FakeProvider([[text("x"), done()]]),
    providers: [],
    github,
    dashboard: new DashboardCache(github, () => []),
    repos: new RepoList(store.db),
    jobs,
    watch,
    actions,
    records,
    summarizeEvery: 0,
  });
  const cfg: WorkerConfig = {
    id: "w1",
    url: "http://capo",
    token: "t",
    place: "local",
    dataDir: "/nonexistent",
    maxJobs: 2,
    credentials: ["gh"],
    repos: [],
    tools: ["node"],
    autoProvision: false,
    waitMs: 10,
    rules: "Be brief.",
  };
  const fetch = ((url: string, init?: RequestInit) =>
    app.request(url.replace("http://capo", ""), init)) as typeof globalThis.fetch;
  const released: [string, string, boolean | undefined][] = [];
  const checkouts = {
    worktree: async (repo: string, jobId: string) => `/wt/${repo}/${jobId}`,
    release: async (repo: string, jobId: string, failed?: boolean) => {
      released.push([repo, jobId, failed]);
    },
    cacheEnv: (repo: string) => ({ CARGO_TARGET_DIR: `/cache/${repo}/target` }),
  };
  return { app, jobs, cfg, fetch, checkouts, released };
}

describe("runWorker", () => {
  it("claims queued jobs it has kinds for, streams events, and finishes with reports", async () => {
    const { jobs, cfg, fetch } = harness();
    const a = jobs.enqueue({
      project: "p",
      kind: "echo",
      input: { what: "hi", ask: true },
      needs: {},
    });
    const b = jobs.enqueue({ project: "p", kind: "echo", input: { what: "fail" }, needs: {} });
    jobs.enqueue({ project: "p", kind: "other", input: {}, needs: {} });
    const log: string[] = [];
    const n = await runWorker(
      cfg,
      { kinds: [echo], fetch, checkouts: harness().checkouts, log: (l) => log.push(l) },
      { stopWhenIdle: true },
    );
    expect(n).toBe(2);
    const ja = jobs.get(a.id);
    expect(ja).toMatchObject({ status: "done", worker: "w1", place: "local" });
    expect(ja?.result?.done).toBe("echoed hi");
    expect(ja?.result?.attention[0]).toMatchObject({
      kind: "approval",
      id: `${a.id.slice(0, 8)}-1`,
      recommended: "yes",
      answer: null,
    });
    expect(jobs.eventsOf(a.id).map((e) => e.text)).toEqual(["echoing hi"]);
    expect(jobs.get(b.id)).toMatchObject({ status: "failed", error: "asked to fail" });
    expect(jobs.list({ status: "queued" }).map((j) => j.kind)).toEqual(["other"]);
    expect(jobs.workers()[0]).toMatchObject({ id: "w1", kinds: ["echo"], max_jobs: 2 });
  });

  it("rejects a token it does not have", async () => {
    const { jobs, cfg, fetch } = harness();
    jobs.enqueue({ project: "p", kind: "echo", input: { what: "x" }, needs: {} });
    const log: string[] = [];
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    await runWorker(
      { ...cfg, token: "wrong" },
      { kinds: [echo], fetch, checkouts: harness().checkouts, log: (l) => log.push(l) },
      { signal: abort.signal },
    );
    expect(log.some((l) => l.includes("HTTP 401"))).toBe(true);
    expect(jobs.list({ status: "queued" })).toHaveLength(1);
  });
});

describe("hermeticEnv", () => {
  it("keeps only the allowlist and FIO_JOB_ overrides", async () => {
    const { hermeticEnv } = await import("../src/worker/kinds/claude-code.ts");
    const env = hermeticEnv({
      HOME: "/h",
      PATH: "/bin",
      CLAUDECODE: "1",
      ANTHROPIC_BASE_URL: "http://proxy",
      FIO_JOB_GIT_AUTHOR_NAME: "fio",
    });
    expect(env).toEqual({ HOME: "/h", PATH: "/bin", GIT_AUTHOR_NAME: "fio" });
  });
});

describe("codexEvent", () => {
  it("reduces JSONL events to progress, text, and usage", async () => {
    const { codexEvent } = await import("../src/worker/kinds/codex.ts");
    expect(codexEvent("not json")).toBeNull();
    expect(codexEvent(JSON.stringify({ type: "thread.started" }))).toBeNull();
    expect(
      codexEvent(
        JSON.stringify({
          type: "item.completed",
          item: { type: "command_execution", command: "ls -la" },
        }),
      ),
    ).toEqual({ progress: "shell ls -la" });
    expect(
      codexEvent(
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: '{"done":"x"}' },
        }),
      ),
    ).toEqual({ text: '{"done":"x"}' });
    expect(
      codexEvent(
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 8 },
        }),
      ),
    ).toEqual({
      usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 8 },
    });
  });
});

describe("worktrees per job", () => {
  it("prepares a worktree for each repo the job needs, passes cache env, and releases it with the outcome", async () => {
    const { jobs, cfg, fetch, checkouts, released } = harness();
    const seen: { path: string; env: Record<string, string> }[] = [];
    const kind: JobKind = {
      name: "look",
      needs: (input) => ({ repos: [String(input.repo)] }),
      async run(input, ctx) {
        seen.push({ path: ctx.repoPath(String(input.repo)), env: ctx.env });
        if (input.fail) throw new Error("nope");
        return {
          done: "looked",
          next: "",
          blockers: "",
          decisions: "",
          snippet: "",
          attention: [],
        };
      },
    };
    const ok = jobs.enqueue({
      project: "josh/fio",
      kind: "look",
      input: { repo: "josh/fio" },
      needs: {},
    });
    const bad = jobs.enqueue({
      project: "josh/fio",
      kind: "look",
      input: { repo: "josh/fio", fail: true },
      needs: {},
    });
    jobs.enqueue({ project: "x", kind: "look", input: { repo: "other/repo" }, needs: {} });
    await runWorker(
      { ...cfg, repos: ["josh/fio"] },
      {
        kinds: [kind],
        fetch,
        checkouts: { ...checkouts, changedFiles: async () => ["src/changed.ts"] },
      },
      { stopWhenIdle: true },
    );
    expect(seen[0]).toEqual({
      path: `/wt/josh/fio/${ok.id}`,
      env: { CARGO_TARGET_DIR: "/cache/josh/fio/target" },
    });
    expect(released).toEqual([
      ["josh/fio", ok.id, false],
      ["josh/fio", bad.id, true],
    ]);
    expect(jobs.get(ok.id)?.result?.artifacts.files).toEqual(["src/changed.ts"]);
    expect(jobs.get(ok.id)?.tags).toContain("dir:src");
    expect(jobs.get(bad.id)?.status).toBe("failed");
    expect(jobs.list({ status: "failed" }).map((j) => j.error)).toContain(
      "repo other/repo is not one this worker handles",
    );
  });
});

describe("kept worktrees", () => {
  it("shares one worktree by key across jobs, keeps it, and gives the kind capo calls", async () => {
    const { jobs, cfg, fetch, checkouts, released } = harness();
    const seen: string[] = [];
    let status: unknown;
    const kind: JobKind = {
      name: "lane",
      needs: (input) => ({ repos: [String(input.repo)] }),
      worktreeKey: () => "lane-josh__fio",
      keepWorktree: true,
      async run(input, ctx) {
        seen.push(ctx.repoPath(String(input.repo)));
        status = await ctx.capo?.("GET", "/api/status");
        return { done: "ok", next: "", blockers: "", decisions: "", snippet: "", attention: [] };
      },
    };
    for (let i = 0; i < 2; i++)
      jobs.enqueue({ project: "josh/fio", kind: "lane", input: { repo: "josh/fio" }, needs: {} });
    // A second lane job for the repo is not claimed while the first runs, so it takes two passes.
    for (let i = 0; i < 2; i++)
      await runWorker(
        { ...cfg, repos: ["josh/fio"] },
        { kinds: [kind], fetch, checkouts },
        { stopWhenIdle: true },
      );
    expect(seen).toEqual(["/wt/josh/fio/lane-josh__fio", "/wt/josh/fio/lane-josh__fio"]);
    expect(released).toEqual([]);
    expect(status).toBeTruthy();
  });
});

describe("profiles in kinds", () => {
  it("turns a job profile into claude and codex flags, with explicit models winning", async () => {
    const claude = (await import("../src/worker/kinds/claude-code.ts")).profileArgs;
    const codex = (await import("../src/worker/kinds/codex.ts")).profileArgs;
    expect(claude({ profile: { tier: "cheap", effort: "low" } })).toEqual([
      "--model",
      "haiku",
      "--effort",
      "low",
    ]);
    expect(claude({ model: "opus", profile: { tier: "cheap", effort: "high" } })).toEqual([
      "--model",
      "opus",
      "--effort",
      "high",
    ]);
    expect(claude({})).toEqual([]);
    expect(codex({ profile: { tier: "strong", effort: "high" } })).toEqual([
      "-c",
      'model_reasoning_effort="high"',
    ]);
    expect(codex({ profile: { tier: "mid", effort: "low", model: "gpt-x" } })).toEqual([
      "-m",
      "gpt-x",
      "-c",
      'model_reasoning_effort="low"',
    ]);
  });
});

describe("heartbeats", () => {
  it("checks in while full and pulses a quiet job", async () => {
    const { jobs, cfg, fetch, checkouts } = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: JobKind = {
      name: "slow",
      async run() {
        await gate;
        return { done: "slept", next: "", blockers: "", decisions: "", snippet: "", attention: [] };
      },
    };
    const j = jobs.enqueue({ project: "p", kind: "slow", input: {}, needs: {} });
    const claims: number[] = [];
    const counting = (async (url: string, init?: RequestInit) => {
      if (url.includes("/claim")) claims.push(JSON.parse(String(init?.body)).wait_ms);
      return fetch(url, init);
    }) as typeof globalThis.fetch;
    const run = runWorker(
      { ...cfg, maxJobs: 1, heartbeatMs: 40 },
      { kinds: [slow], fetch: counting, checkouts },
      { stopWhenIdle: true },
    );
    await new Promise((r) => setTimeout(r, 200));
    const before = jobs.get(j.id)?.claimed_at ?? 0;
    const heartbeat = (
      jobs as unknown as { db: { prepare: (s: string) => { get: (id: string) => { h: number } } } }
    ).db
      .prepare("SELECT heartbeat_at AS h FROM jobs WHERE id = ?")
      .get(j.id).h;
    expect(heartbeat).toBeGreaterThanOrEqual(before);
    expect(claims.filter((w) => w === 0).length).toBeGreaterThanOrEqual(2);
    expect(jobs.workers()[0]?.running).toBe(1);
    release();
    await run;
    expect(jobs.get(j.id)?.status).toBe("done");
  });
});

describe("retries", () => {
  it("retries a finish when the capo is briefly unreachable, and gives up on a permanent error", async () => {
    const { jobs, cfg, fetch, checkouts } = harness();
    const j = jobs.enqueue({ project: "p", kind: "echo", input: { what: "hi" }, needs: {} });
    let failures = 2;
    const flaky = (async (url: string, init?: RequestInit) => {
      if (url.includes("/finish") && failures-- > 0) return new Response("down", { status: 503 });
      return fetch(url, init);
    }) as typeof globalThis.fetch;
    const log: string[] = [];
    await runWorker(
      { ...cfg, retries: 3, retryMs: 5, heartbeatMs: 10 },
      { kinds: [echo], fetch: flaky, checkouts, log: (l) => log.push(l) },
      { stopWhenIdle: true },
    );
    expect(jobs.get(j.id)?.status).toBe("done");
    expect(log.filter((l) => l.includes("retry")).length).toBe(2);
  }, 20_000);
});

describe("repo list refresh", () => {
  it("picks up a repo added to the capo after the worker started", async () => {
    const { jobs, cfg, fetch, checkouts } = harness();
    const kind: JobKind = {
      name: "look",
      needs: (input) => ({ repos: [String(input.repo)] }),
      async run() {
        return {
          done: "looked",
          next: "",
          blockers: "",
          decisions: "",
          snippet: "",
          attention: [],
        };
      },
    };
    const j = jobs.enqueue({
      project: "josh/adrs",
      kind: "look",
      input: { repo: "josh/adrs" },
      needs: { repos: ["josh/adrs"] },
    });
    const log: string[] = [];
    const abort = new AbortController();
    let calls = 0;
    const run = runWorker(
      { ...cfg, repos: ["josh/fio"], waitMs: 5 },
      {
        kinds: [kind],
        fetch,
        checkouts,
        log: (l) => log.push(l),
        reposEveryMs: 20,
        repos: async () => {
          calls++;
          return ["josh/adrs", "josh/fio"];
        },
      },
      { signal: abort.signal },
    );
    for (let i = 0; i < 50 && jobs.get(j.id)?.status !== "done"; i++)
      await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    await run;
    expect(calls).toBeGreaterThan(0);
    expect(jobs.get(j.id)?.status).toBe("done");
    expect(log).toContain("now handling josh/adrs");
  });
});

describe("worker restart requests", () => {
  it("stops claiming, keeps checking in, and waits for work to finish before restarting", async () => {
    const { jobs, cfg, fetch, checkouts } = harness();
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: JobKind = {
      name: "slow",
      async run() {
        started();
        await held;
        return {
          done: "finished",
          next: "",
          blockers: "",
          decisions: "",
          snippet: "",
          attention: [],
        };
      },
    };
    const job = jobs.enqueue({ project: "p", kind: "slow", input: {}, needs: {} });
    let restarting = false;
    let returned = false;
    const run = runWorker(
      { ...cfg, maxJobs: 1, heartbeatMs: 10, details: { started_at: Date.now() - 1000 } },
      {
        kinds: [slow],
        fetch,
        checkouts,
        onRestart: () => {
          restarting = true;
        },
      },
      { stopWhenIdle: true },
    ).then((n) => {
      returned = true;
      return n;
    });
    await began;
    jobs.requestRestart(cfg.id);
    const queued = jobs.enqueue({ project: "p", kind: "slow", input: {}, needs: {} });
    await new Promise((r) => setTimeout(r, 80));
    expect(restarting).toBe(true);
    expect(returned).toBe(false);
    expect(jobs.workers()[0]?.updating).toBe(true);
    expect(jobs.workers()[0]?.last_seen).toBeGreaterThan(jobs.restartRequested(cfg.id) ?? 0);
    release();
    expect(await run).toBe(1);
    expect(jobs.get(job.id)?.status).toBe("done");
    expect(jobs.get(queued.id)?.status).toBe("queued");
  });
});
