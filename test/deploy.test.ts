import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { Deployer, deployConfig, prOf } from "../src/server/deploy.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { Watch } from "../src/server/watch.ts";
import { deployKind, type Exec } from "../src/worker/kinds/deploy.ts";
import type { JobKind, KindContext } from "../src/worker/kinds/types.ts";
import { type Run, SelfUpdate } from "../src/worker/update.ts";
import { runWorker, type WorkerConfig } from "../src/worker/worker.ts";
import { done, FakeGitHub, FakeProvider, text } from "./fakes.ts";

const cfg = deployConfig({ FIO_DEPLOY_SPRITE: "fio", FIO_WATCH_MINUTES: "5", HOME: "/h" });

function setup() {
  const store = new Store(":memory:");
  const jobs = new JobStore(store.db);
  const actions = new ActionStore(store.db);
  const github = new FakeGitHub([], {
    "/repos/joshrotenberg/fio/pulls/9": {
      state: "open",
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      head: { sha: "h9" },
    },
  });
  const deployer = new Deployer(jobs, cfg, { github, deployed: () => "d0" });
  const app = createApp(store, {
    token: "t",
    capo: new FakeProvider([[text("x"), done()]]),
    providers: [],
    github,
    dashboard: new DashboardCache(github, () => []),
    repos: new RepoList(store.db),
    jobs,
    watch: new Watch(store.db, jobs, "josh"),
    actions,
    records: new RecordStore(store.db),
    summarizeEvery: 0,
    afterMerge: (m) => deployer.merged(m),
  });
  const auth = { Authorization: "Bearer t", "Content-Type": "application/json" };
  return { app, store, jobs, actions, auth, github, deployer };
}

const MIN = 60_000;
const t0 = Date.parse("2026-10-25T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const commit = (sha: string, pr: number, at: number) => ({
  sha,
  commit: { message: `feat: change ${pr} (#${pr})\n\nbody`, committer: { date: iso(at) } },
});
const COMPARE = "/repos/joshrotenberg/fio/compare/d0...main";

describe("deploy once merges settle", () => {
  it("is off without FIO_DEPLOY_SPRITE and carries the capo's settings when on", () => {
    expect(deployConfig({})).toBeNull();
    expect(cfg).toEqual({
      repo: "joshrotenberg/fio",
      sprite: "fio",
      env: { FIO_DEPLOY_SPRITE: "fio", FIO_WATCH_MINUTES: "5" },
    });
  });

  it("reads the pull request from squash and merge commit messages", () => {
    expect(prOf("fix: a thing (#143)\n\nmore")).toBe(143);
    expect(prOf("Merge pull request #80 from josh/branch")).toBe(80);
    expect(prOf("chore: direct push")).toBeNull();
  });

  it("ships three merges within ten minutes as one deploy", async () => {
    const { jobs, github, deployer } = setup();
    github.setRest(COMPARE, {
      ahead_by: 3,
      commits: [commit("c1", 1, t0), commit("c2", 2, t0 + 3 * MIN), commit("c3", 3, t0 + 6 * MIN)],
    });
    for (const at of [t0, t0 + 3 * MIN, t0 + 6 * MIN]) {
      deployer.merged({ repo: "joshrotenberg/fio" }, at);
      expect(await deployer.tick(at + MIN)).toBeNull();
    }
    expect(jobs.list()).toEqual([]);
    expect(await deployer.tick(t0 + 15 * MIN)).toBeNull();
    const job = await deployer.tick(t0 + 16 * MIN);
    expect(job?.kind).toBe("deploy");
    expect(job?.needs).toEqual({ repos: ["joshrotenberg/fio"], credentials: ["sprite"] });
    expect(job?.input).toMatchObject({
      sprite: "fio",
      sha: "c3",
      pr: 3,
      prs: [1, 2, 3],
      reason: "main is 3 commits ahead of d0",
      env: { FIO_WATCH_MINUTES: "5" },
    });
    // One deploy queued or running at a time.
    expect(await deployer.tick(t0 + 30 * MIN)).toBeNull();
    expect(jobs.list().filter((j) => j.kind === "deploy")).toHaveLength(1);
  });

  it("deploys a merge made on GitHub after one settle window", async () => {
    const { github, deployer } = setup();
    github.setRest(COMPARE, { ahead_by: 1, commits: [commit("g1", 80, t0)] });
    expect(await deployer.tick(t0 + 5 * MIN)).toBeNull();
    expect((await deployer.tick(t0 + 10 * MIN))?.input).toMatchObject({ sha: "g1", prs: [80] });
  });

  it("does nothing when main is not ahead, the commit is unknown, or it is off", async () => {
    const { jobs, github, deployer } = setup();
    github.setRest(COMPARE, { ahead_by: 0, commits: [] });
    expect(await deployer.tick(t0)).toBeNull();
    const unknown = new Deployer(jobs, cfg, { github, deployed: () => null });
    expect(await unknown.tick(t0)).toBeNull();
    const off = new Deployer(jobs, null, { github, deployed: () => "d0" });
    expect(await off.tick(t0)).toBeNull();
    // A merge on another repo does not start the window.
    github.setRest(COMPARE, { ahead_by: 1, commits: [commit("c1", 1, t0 - 20 * MIN)] });
    deployer.merged({ repo: "joshrotenberg/parole" }, t0);
    expect(await deployer.tick(t0)).not.toBeNull();
  });

  it("does not queue the same head again after its deploy failed", async () => {
    const { store, github, deployer } = setup();
    github.setRest(COMPARE, { ahead_by: 1, commits: [commit("c1", 1, t0)] });
    const job = await deployer.tick(t0 + 10 * MIN);
    if (!job) throw new Error("expected a deploy");
    store.db.prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(job.id);
    expect(await deployer.tick(t0 + 20 * MIN)).toBeNull();
    github.setRest(COMPARE, { ahead_by: 2, commits: [commit("c1", 1, t0), commit("c2", 2, t0)] });
    expect((await deployer.tick(t0 + 20 * MIN))?.input).toMatchObject({ sha: "c2" });
  });

  it("starts the settle window on a merge confirmed from the chat, without queuing", async () => {
    const { app, jobs, actions, auth, github, deployer } = setup();
    github.setRest(COMPARE, { ahead_by: 1, commits: [commit("mergesha", 9, 0)] });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "joshrotenberg/fio", number: 9 },
      "Merge joshrotenberg/fio#9",
    );
    const res = await app.request(`/api/actions/${a.id}/confirm`, {
      method: "POST",
      headers: auth,
    });
    expect((await res.json()).status).toBe("done");
    expect(jobs.list({ status: "queued" })).toEqual([]);
    expect(await deployer.tick()).toBeNull();
    expect((await deployer.tick(Date.now() + 11 * MIN))?.input).toMatchObject({
      sha: "mergesha",
      prs: [9],
    });
  });
});

describe("worker restart record", () => {
  it("shows a restart as a finished job, and a failed update as a failed one", async () => {
    const { app, jobs, auth } = setup();
    const post = (body: unknown) =>
      app.request("/api/workers/mac/restart", {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
    expect(
      (await post({ project: "joshrotenberg/fio", from: "aaaaaaa1", to: "bbbbbbb2" })).status,
    ).toBe(201);
    await post({
      project: "joshrotenberg/fio",
      from: "aaaaaaa1",
      to: "ccccccc3",
      error: "npm ci: boom",
    });
    expect((await post({ project: "joshrotenberg/fio" })).status).toBe(400);
    const ok = jobs.list({ status: "done" })[0];
    const failed = jobs.list({ status: "failed" })[0];
    expect(ok).toMatchObject({ kind: "restart", status: "done", worker: "mac", place: "local" });
    expect(ok?.result?.done).toBe("Worker mac updated from aaaaaaa to bbbbbbb and restarted.");
    expect(failed).toMatchObject({ kind: "restart", status: "failed" });
    expect(failed?.error).toContain("npm ci: boom");
  });
});

function kindCtx(): KindContext & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    job: {} as KindContext["job"],
    signal: new AbortController().signal,
    emit: (e) => events.push(e.text),
    repoPath: () => "/wt/fio",
    dataDir: "/d",
    rules: "",
    env: { npm_config_cache: "/cache/npm" },
  };
}

describe("deploy kind", () => {
  it("installs and runs deploy.sh in the checkout with the capo's settings", async () => {
    const calls: { cmd: string; cwd: string; watch?: string; cache?: string }[] = [];
    const exec: Exec = async (cmd, args, o) => {
      calls.push({
        cmd: [cmd, ...args].join(" "),
        cwd: o.cwd,
        watch: o.env.FIO_WATCH_MINUTES,
        cache: o.env.npm_config_cache,
      });
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, lines: ["abcdef123456"] };
      if (cmd === "scripts/deploy.sh") return { code: 0, lines: ["install: fio is up"] };
      return { code: 0, lines: [] };
    };
    const kind = deployKind({ exec });
    expect(kind.needs?.({ sprite: "fio" })).toEqual({
      credentials: ["sprite"],
      repos: ["joshrotenberg/fio"],
    });
    const report = await kind.run(
      {
        sprite: "fio",
        sha: "b",
        reason: "joshrotenberg/fio#2 merged",
        env: { FIO_WATCH_MINUTES: "5" },
      },
      kindCtx(),
    );
    expect(calls.map((c) => c.cmd)).toEqual([
      "git merge-base --is-ancestor b HEAD",
      "git rev-parse HEAD",
      "npm ci --no-audit --no-fund",
      "scripts/deploy.sh fio",
    ]);
    expect(
      calls.every((c) => c.cwd === "/wt/fio" && c.watch === "5" && c.cache === "/cache/npm"),
    ).toBe(true);
    expect(report.done).toBe(
      "Deployed joshrotenberg/fio at abcdef1 to the Sprite fio (joshrotenberg/fio#2 merged).",
    );
    expect(report.snippet).toBe("install: fio is up");
  });

  it("refuses a checkout without the merge and fails when deploy.sh does", async () => {
    const missing = deployKind({ exec: async () => ({ code: 1, lines: [] }) });
    await expect(missing.run({ sprite: "fio", sha: "b" }, kindCtx())).rejects.toThrow(
      "does not contain b",
    );
    const broken = deployKind({
      exec: async (cmd) =>
        cmd === "scripts/deploy.sh" ? { code: 1, lines: ["rolling back"] } : { code: 0, lines: [] },
    });
    await expect(broken.run({ sprite: "fio" }, kindCtx())).rejects.toThrow(
      /exited 1: rolling back/,
    );
  });
});

/** A git and npm for the self-updater: a checkout at `head` on `branch`, a remote at `remote`. */
function fakeRepo(s: {
  head: string;
  remote: string;
  branch?: string;
  dirty?: boolean;
  ff?: boolean;
  ci?: number;
}) {
  const calls: string[] = [];
  const run: Run = async (cmd, args) => {
    const c = [cmd, ...args].join(" ");
    calls.push(c);
    if (c === "git rev-parse HEAD") return { code: 0, out: s.head };
    if (c === "git rev-parse origin/main") return { code: 0, out: s.remote };
    if (c.startsWith("git symbolic-ref")) return { code: 0, out: s.branch ?? "main" };
    if (c.startsWith("git status")) return { code: 0, out: s.dirty ? " M src/x.ts" : "" };
    if (c.startsWith("git merge-base")) return { code: s.ff === false ? 1 : 0, out: "" };
    if (c.startsWith("git merge --ff-only")) {
      s.head = s.remote;
      return { code: 0, out: "" };
    }
    if (c.startsWith("npm ci")) return { code: s.ci ?? 0, out: s.ci ? "ERR lockfile" : "" };
    return { code: 0, out: "" };
  };
  return { run, calls };
}

describe("SelfUpdate", () => {
  it("finds nothing when the remote has not moved", async () => {
    const u = await SelfUpdate.start({ run: fakeRepo({ head: "a", remote: "a" }).run });
    expect(await u?.pending()).toBeNull();
  });

  it("skips a checkout on another branch, with local changes, or that does not fast-forward", async () => {
    for (const s of [{ branch: "feat/x" }, { dirty: true }, { ff: false }]) {
      const logs: string[] = [];
      const u = await SelfUpdate.start({
        run: fakeRepo({ head: "a", remote: "b", ...s }).run,
        log: (l) => logs.push(l),
      });
      expect(await u?.pending()).toBeNull();
      await u?.pending();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("skipped");
    }
  });

  it("fast-forwards and installs, or puts the checkout back and does not retry that commit", async () => {
    const good = fakeRepo({ head: "a", remote: "b" });
    const u = await SelfUpdate.start({ run: good.run });
    expect(await u?.pending()).toBe("b");
    await u?.apply();
    expect(good.calls).toContain("git merge --ff-only --quiet b");
    expect(good.calls).toContain("npm ci --no-audit --no-fund");

    const bad = fakeRepo({ head: "a", remote: "b", ci: 1 });
    const v = await SelfUpdate.start({ run: bad.run });
    expect(await v?.pending()).toBe("b");
    await expect(v?.apply()).rejects.toThrow("npm ci: ERR lockfile");
    expect(bad.calls).toContain("git reset --keep a");
    expect(v?.target).toBeNull();
    expect(await v?.pending()).toBeNull();
  });
});

describe("runWorker self-update", () => {
  const base: WorkerConfig = {
    id: "w1",
    url: "http://capo",
    token: "t",
    place: "local",
    dataDir: "/nonexistent",
    maxJobs: 2,
    credentials: [],
    repos: [],
    tools: [],
    autoProvision: false,
    waitMs: 10,
    rules: "",
  };
  const checkouts = {
    worktree: async () => "/wt",
    release: async () => {},
    cacheEnv: () => ({}),
  };

  it("stops before claiming when idle with an update ready, and never asks while a job runs", async () => {
    const { app, jobs } = setup();
    const fetch = ((url: string, init?: RequestInit) =>
      app.request(url.replace("http://capo", ""), init)) as typeof globalThis.fetch;
    let running = false;
    let askedWhileRunning = false;
    let asks = 0;
    const slow: JobKind = {
      name: "slow",
      async run() {
        running = true;
        await new Promise((r) => setTimeout(r, 30));
        running = false;
        return { done: "ok", next: "", blockers: "", decisions: "", snippet: "", attention: [] };
      },
    };
    jobs.enqueue({ project: "p", kind: "slow", input: {}, needs: {} });
    const n = await runWorker(base, {
      kinds: [slow],
      fetch,
      checkouts,
      update: {
        everyMs: 0,
        ready: async () => {
          if (running) askedWhileRunning = true;
          asks++;
          // Ready from the second idle check on: the first one lets the queued job be claimed.
          return asks > 1;
        },
      },
    });
    expect(n).toBe(1);
    expect(askedWhileRunning).toBe(false);
    // A job queued now is left for after the restart.
    jobs.enqueue({ project: "p", kind: "slow", input: {}, needs: {} });
    const m = await runWorker(base, {
      kinds: [slow],
      fetch,
      checkouts,
      update: { everyMs: 0, ready: async () => true },
    });
    expect(m).toBe(0);
    expect(jobs.list({ status: "queued" })).toHaveLength(1);
  });
});
