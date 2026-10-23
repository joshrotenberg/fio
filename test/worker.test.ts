import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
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
      attention: input.ask ? [{ kind: "approval", text: "ok?", options: ["yes", "no"] }] : [],
    };
  },
};

function harness() {
  const store = new Store(":memory:");
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const actions = new ActionStore(store.db);
  const github = new FakeGitHub([]);
  const app = createApp(store, {
    token: "t",
    capo: new FakeProvider([[text("x"), done()]]),
    providers: [],
    github,
    dashboard: new DashboardCache(github, []),
    repos: [],
    jobs,
    watch,
    actions,
  });
  const cfg: WorkerConfig = {
    id: "w1",
    url: "http://capo",
    token: "t",
    place: "local",
    reposDir: "/nonexistent",
    dataDir: "/nonexistent",
    maxJobs: 2,
    credentials: ["gh"],
    repos: [],
    waitMs: 10,
    rules: "Be brief.",
  };
  const fetch = ((url: string, init?: RequestInit) =>
    app.request(url.replace("http://capo", ""), init)) as typeof globalThis.fetch;
  return { app, jobs, cfg, fetch };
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
      { kinds: [echo], fetch, log: (l) => log.push(l) },
      { stopWhenIdle: true },
    );
    expect(n).toBe(2);
    const ja = jobs.get(a.id);
    expect(ja).toMatchObject({ status: "done", worker: "w1", place: "local" });
    expect(ja?.result?.done).toBe("echoed hi");
    expect(ja?.result?.attention[0]).toMatchObject({
      kind: "approval",
      id: `${a.id.slice(0, 8)}-1`,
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
      { kinds: [echo], fetch, log: (l) => log.push(l) },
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
