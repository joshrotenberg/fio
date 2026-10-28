import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { build, sse } from "./app-harness.ts";
import { FakeGitHub, repo } from "./fakes.ts";

describe("changes endpoints", () => {
  const pr = (state = "OPEN", checks = "FAILURE") => ({
    __typename: "PullRequest",
    title: "feat: tracked change",
    url: "https://github.com/josh/fio/pull/5",
    state,
    isDraft: false,
    updatedAt: "2026-10-23T10:00:00Z",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] },
  });

  it("tracks a PR mentioned in chat, serves cached state, and refreshes it after merging", async () => {
    const { app, github } = build();
    const graphql = vi.spyOn(github, "graphql").mockResolvedValue({ r0: { item: pr() } });
    await sse(
      await app.request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Check josh/fio#5" }),
      }),
    );
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toMatchObject([
      {
        repo: "josh/fio",
        number: 5,
        title: "feat: tracked change",
        state: "open",
        checks: "failure",
        url: "https://github.com/josh/fio/pull/5",
        created_by: "human",
      },
    ]);
    await app.request("/api/changes");
    expect(graphql).toHaveBeenCalledTimes(1);
    graphql.mockResolvedValue({ r0: { item: pr("MERGED", "SUCCESS") } });
    const refreshed = await (await app.request("/api/changes?refresh=1")).json();
    expect(refreshed.changes[0]).toMatchObject({ state: "merged", checks: "success" });
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("backfills old messages and captures assistant references without a successful turn", async () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "Earlier: https://github.com/josh/fio/pull/5" }]);
    const { app, github } = build({ store });
    vi.spyOn(github, "graphql").mockResolvedValue({
      r0: { item: pr() },
      r1: { item: { ...pr(), url: "https://github.com/josh/fio/pull/6" } },
    });
    store.add("assistant", [{ type: "text", text: "Also josh/fio#6" }]);
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes.map((c: { number: number }) => c.number)).toEqual([5, 6]);
  });

  it("skips malformed stored reports without blocking startup or valid backfill", async () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    for (const result of [
      "not JSON",
      '{"artifacts":null}',
      JSON.stringify(JobResult.parse({ done: "josh/fio#5" })),
    ]) {
      const job = jobs.enqueue({ kind: "shell", project: "josh/fio", input: {}, needs: {} });
      store.db.prepare("UPDATE jobs SET result = ? WHERE id = ?").run(result, job.id);
    }
    const { app, github } = build({ store });
    vi.spyOn(github, "graphql").mockResolvedValue({ r0: { item: pr() } });
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0].number).toBe(5);
  });

  it("tracks PRs and commits from a finished worker report and backfills reports on restart", async () => {
    const { app, jobs, github, store } = build();
    const job = jobs.enqueue({ kind: "shell", project: "josh/fio", input: {}, needs: {} });
    jobs.claim("mac", {
      place: "local",
      kinds: ["shell"],
      credentials: [],
      repos: [],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(job.id, {
      result: JobResult.parse({
        done: "Opened https://github.com/josh/fio/pull/5",
        artifacts: { commits: ["abcdef1234567890"], prs: ["5"] },
      }),
    });
    vi.spyOn(github, "graphql").mockResolvedValue({});
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toHaveLength(2);
    expect(view.changes.every((c: { created_by: string }) => c.created_by === "fio")).toBe(true);
    expect(view.changes.some((c: { kind: string }) => c.kind === "commit")).toBe(true);
    // Rebuild the index from older reports, as on the first start after upgrading.
    store.db.exec("DELETE FROM changes");
    const restarted = build({ store });
    vi.spyOn(restarted.github, "graphql").mockResolvedValue({});
    expect((await (await restarted.app.request("/api/changes")).json()).changes).toHaveLength(2);
  });
});

describe("DashboardCache", () => {
  it("does not let a fetch for an old repo list serve or replace the current one", async () => {
    const list = ["josh/fio", "josh/parole"];
    const releases: (() => void)[] = [];
    const github = new FakeGitHub([repo("fio")]);
    github.dashboard = async (names: string[]) => {
      github.calls.push(`dashboard ${names.join(",")}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      return names.map((n) => repo(n.split("/")[1] ?? n));
    };
    const cache = new DashboardCache(github, () => list);
    const first = cache.get(true);
    list.splice(1, 1);
    const second = cache.get(true);
    expect(github.calls).toEqual(["dashboard josh/fio,josh/parole", "dashboard josh/fio"]);
    // The newer fetch finishes first, then the stale one.
    releases[1]?.();
    await second;
    releases[0]?.();
    await first;
    const d = await cache.get();
    expect(d.repos.map((r) => r.name)).toEqual(["fio"]);
    expect(github.calls).toHaveLength(2);
  });
});

describe("GET /api/ref", () => {
  it("answers a merged PR's title and state, and caches it", async () => {
    const github = new FakeGitHub([], {
      "/repos/josh/adrs/issues/396": {
        title: "fix: run ADR014 with the detected format",
        state: "closed",
        html_url: "https://github.com/josh/adrs/pull/396",
        pull_request: { merged_at: "2026-10-24T20:00:00Z" },
      },
    });
    const { app } = build({ github });
    const get = async () => (await app.request("/api/ref?repo=josh/adrs&number=396")).json();
    expect(await get()).toEqual({
      repo: "josh/adrs",
      number: 396,
      title: "fix: run ADR014 with the detected format",
      kind: "pr",
      state: "merged",
      url: "https://github.com/josh/adrs/pull/396",
    });
    await get();
    expect(github.calls.filter((c) => c.includes("issues/396"))).toHaveLength(1);
  });

  it("refuses a malformed repo and answers 404 for an unknown number", async () => {
    const { app } = build();
    expect((await app.request("/api/ref?repo=nope&number=1")).status).toBe(400);
    expect((await app.request("/api/ref?repo=josh/fio&number=1")).status).toBe(404);
  });
});
