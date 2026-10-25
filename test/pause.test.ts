import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PauseBanner } from "../src/client/components/PauseControl.tsx";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { Pause } from "../src/server/pause.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { pauseTools } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import type { Dashboard } from "../src/shared/schema.ts";
import { done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

const mac = {
  place: "local" as const,
  kinds: ["claude-code", "codex"],
  credentials: ["gh", "claude", "codex"],
  repos: ["josh/fio", "josh/other"],
  max_jobs: 2,
  running: 0,
  cpus: 1,
  free_mb: 1,
  wait_ms: 0,
};
const issue = {
  number: 5,
  title: "feat: a",
  url: "u5",
  author: "josh",
  labels: ["p1", "size/small"],
  linked_prs: [],
  updated_at: "",
};
const dash = (): Dashboard => ({
  repos: [repo("fio", { pulls: [], issues: [issue] })],
  fetched_at: 1,
  error: null,
});

describe("the pause store", () => {
  it("pauses with a reason and an end, keeps its start when changed, and resumes when time is up", () => {
    const pause = new Pause(new DatabaseSync(":memory:"));
    const seen: boolean[] = [];
    pause.events.on("changed", (s: { paused: boolean }) => seen.push(s.paused));
    expect(pause.paused(0)).toBe(false);
    pause.pause({ until: 5000, reason: "budget", by: "bb" }, 1000);
    expect(pause.state(2000)).toEqual({
      paused: true,
      since: 1000,
      until: 5000,
      reason: "budget",
      by: "bb",
    });
    pause.pause({ until: 9000, reason: "longer" }, 3000);
    expect(pause.state(3000)).toMatchObject({ since: 1000, until: 9000, reason: "longer" });
    expect(pause.paused(9000)).toBe(false);
    expect(seen).toEqual([true, true, false]);
    expect(pause.history().map((h) => [h.action, h.reason])).toEqual([
      ["resume", "time is up"],
      ["pause", "longer"],
      ["pause", "budget"],
    ]);
    expect(() => pause.pause({ until: 10 }, 20)).toThrow("must be in the future");
  });

  it("holds until resumed when no end is given", () => {
    const pause = new Pause(new DatabaseSync(":memory:"));
    pause.pause({}, 1000);
    expect(pause.paused(10 ** 13)).toBe(true);
    pause.resume("dashboard", 2000);
    expect(pause.paused(2000)).toBe(false);
  });
});

describe("what a pause stops", () => {
  it("decides nothing in a watch pass and claims nothing, and both start again on resume", async () => {
    const db = new DatabaseSync(":memory:");
    const pause = new Pause(db);
    const jobs = new JobStore(db, { paused: () => pause.paused() });
    const watch = new Watch(db, jobs, "josh", { paused: () => pause.paused() });
    pause.pause({ reason: "test" });
    expect(await watch.tick(dash())).toEqual([]);
    // The plan is still read, so the dashboard can show it.
    expect(watch.last?.candidates.map((c) => c.number)).toEqual([5]);
    // A job already queued (say, from a Go) waits rather than being claimed.
    jobs.enqueue({
      project: "josh/other",
      kind: "codex",
      input: { repo: "josh/other", prompt: "p" },
      needs: {},
    });
    expect(jobs.claim("mac", mac)).toBeUndefined();
    pause.resume();
    expect(jobs.claim("mac", mac)?.kind).toBe("codex");
    expect((await watch.tick(dash())).map((w) => [w.action, w.number, w.status])).toEqual([
      ["implement_issue", 5, "queued"],
    ]);
  });
});

describe("the pause API and tools", () => {
  const build = () => {
    const store = new Store(":memory:");
    const github = new FakeGitHub([repo("fio")]);
    const pause = new Pause(store.db);
    const jobs = new JobStore(store.db, { paused: () => pause.paused() });
    const repos = new RepoList(store.db, ["josh/fio"]);
    const app = createApp(store, {
      token: "",
      jobs,
      watch: new Watch(store.db, jobs, "josh", { paused: () => pause.paused() }),
      actions: new ActionStore(store.db),
      records: new RecordStore(store.db),
      summarizeEvery: 0,
      capo: new FakeProvider([[text("ok"), done()]]),
      providers: [{ id: "fake", model: "fake-1", configured: true }],
      github,
      dashboard: new DashboardCache(github, () => repos.list()),
      repos,
      pause,
    });
    return { app, pause };
  };
  const post = (path: string, body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("pauses for hours with a reason, shows it in status and health, and resumes", async () => {
    const { app } = build();
    const paused = await (
      await app.request(
        "/api/pause",
        post("/api/pause", { hours: 2, reason: "out of budget", by: "bb" }),
      )
    ).json();
    expect(paused).toMatchObject({ paused: true, reason: "out of budget", by: "bb" });
    expect(paused.until - paused.since).toBe(2 * 3_600_000);
    const status = await (await app.request("/api/status")).json();
    expect(status.pause).toMatchObject({ paused: true, reason: "out of budget" });
    const view = await (await app.request("/api/pause")).json();
    expect(view.history[0]).toMatchObject({ action: "pause", by: "bb" });
    expect(
      (await (await app.request("/api/resume", post("/api/resume", { by: "dashboard" }))).json())
        .paused,
    ).toBe(false);
    expect((await (await app.request("/api/status")).json()).pause.paused).toBe(false);
    expect((await app.request("/api/pause", post("/api/pause", { until: 1 }))).status).toBe(400);
  });

  it("lets the capo pause for a while and resume", async () => {
    const pause = new Pause(new DatabaseSync(":memory:"));
    const [pauseTool, resumeTool] = pauseTools(pause);
    const out = JSON.parse((await pauseTool?.run({ hours: 1, reason: "night" })) ?? "{}");
    expect(out).toMatchObject({ paused: true, reason: "night", by: "capo" });
    await resumeTool?.run({});
    expect(pause.paused()).toBe(false);
  });

  it("shows a banner with since, until, reason and Resume only while paused", () => {
    const html = renderToStaticMarkup(
      createElement(PauseBanner, {
        pause: {
          paused: true,
          since: Date.UTC(2026, 9, 25, 15),
          until: null,
          reason: "budget",
          by: "bb",
        },
        onChange: () => {},
      }),
    );
    expect(html).toContain("Paused");
    expect(html).toContain("until resumed: budget");
    expect(html).toContain("Resume");
    expect(
      renderToStaticMarkup(
        createElement(PauseBanner, {
          pause: { paused: false, since: null, until: null, reason: "", by: "" },
          onChange: () => {},
        }),
      ),
    ).toBe("");
  });
});
