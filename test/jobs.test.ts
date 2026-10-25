import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JobStore } from "../src/server/jobs.ts";
import type { WorkerClaim } from "../src/shared/jobs.ts";

const mac: WorkerClaim = {
  place: "local",
  kinds: ["shell", "claude-code"],
  credentials: ["gh", "claude"],
  repos: ["josh/fio"],
  max_jobs: 2,
  running: 0,
  cpus: 8,
  free_mb: 4096,
  wait_ms: 0,
};

const store = () => new JobStore(new DatabaseSync(":memory:"));

describe("JobStore", () => {
  it("claims the oldest queued job the worker can run, once", () => {
    const s = store();
    const a = s.enqueue(
      { project: "josh/fio", kind: "shell", input: { command: "ls" }, needs: {} },
      1,
    );
    s.enqueue({ project: "josh/fio", kind: "subagent", input: {}, needs: {} }, 2);
    s.enqueue(
      { project: "josh/parole", kind: "shell", input: {}, needs: { repos: ["josh/parole"] } },
      3,
    );
    const c = s.enqueue({ project: "x", kind: "shell", input: {}, needs: { isolation: true } }, 4);
    const d = s.enqueue(
      { project: "josh/fio", kind: "shell", input: {}, needs: { credentials: ["gh"] } },
      5,
    );
    expect(s.claim("mac", mac, 10)?.id).toBe(a.id);
    expect(s.claim("mac", mac, 11)?.id).toBe(d.id);
    expect(s.claim("mac", mac, 12)).toBeUndefined();
    expect(s.get(a.id)).toMatchObject({
      status: "running",
      worker: "mac",
      place: "local",
      claimed_at: 10,
    });
    expect(s.claim("mac", { ...mac, running: 2 }, 13)).toBeUndefined();
    expect(s.claim("box", { ...mac, place: "sprite", repos: [] }, 14)?.id).toBe(c.id);
    expect(s.workers().map((w) => [w.id, w.place])).toEqual([
      ["box", "sprite"],
      ["mac", "local"],
    ]);
  });

  it("records events, finishes with a result or an error, and answers attention items", () => {
    const s = store();
    const j = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    expect(() => s.finish(j.id, { error: "x" })).toThrow("is queued");
    s.claim("mac", mac);
    expect(s.addEvents(j.id, [{ type: "progress", text: "half", data: {} }])).toBe(1);
    expect(s.eventsOf(j.id).map((e) => e.text)).toEqual(["half"]);
    const done = s.finish(j.id, {
      result: {
        done: "ran",
        next: "",
        blockers: "",
        decisions: "",
        snippet: "",
        attention: [
          {
            id: "q1",
            kind: "approval",
            text: "merge?",
            options: ["yes", "no"],
            recommended: null,
            answer: null,
          },
        ],
        artifacts: { commits: [], prs: [], files: [] },
      },
    });
    expect(done.status).toBe("done");
    expect(s.answer(j.id, "q1", "yes")?.result?.attention[0]?.answer).toBe("yes");

    const k = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    s.claim("mac", mac);
    expect(s.finish(k.id, { error: "boom" })).toMatchObject({ status: "failed", error: "boom" });
    expect(s.list({ status: "done" }).map((x) => x.id)).toEqual([j.id]);
  });

  it("cancels queued and running jobs, and requeues jobs with a stale heartbeat", () => {
    const s = store();
    const a = s.enqueue({ project: "p", kind: "shell", input: {}, needs: {} }, 1);
    const b = s.enqueue({ project: "p", kind: "shell", input: {}, needs: {} }, 2);
    s.claim("mac", mac, 100);
    expect(s.cancel(b.id)?.status).toBe("cancelled");
    expect(s.requeueStale(50, 200)).toBe(1);
    expect(s.get(a.id)).toMatchObject({ status: "queued", worker: null });
    s.claim("mac", mac, 300);
    s.addEvents(a.id, [{ type: "status", text: "", data: {} }], 320);
    expect(s.requeueStale(50, 330)).toBe(0);
    expect(s.cancel(a.id)?.status).toBe("cancelled");
  });

  it("emits job on enqueue so a waiting claim can retry", () => {
    const s = store();
    const seen: string[] = [];
    s.events.on("job", (j) => seen.push(j?.id));
    const j = s.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
    expect(seen).toEqual([j.id]);
  });
});

describe("JobStore.find", () => {
  it("finds by id or a unique prefix and refuses an ambiguous one", () => {
    const s = store();
    const a = s.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
    const b = s.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
    expect(s.find(a.id)?.id).toBe(a.id);
    expect(s.find(a.id.slice(0, 8))?.id).toBe(a.id);
    expect(s.find("zzzz")).toBeUndefined();
    const common = a.id[0] === b.id[0] ? a.id[0] : "";
    if (common) expect(() => s.find(common)).toThrow("matches 2 jobs");
  });
});

describe("canRun with tools", () => {
  it("needs the tools unless the worker has mise to install them", async () => {
    const { canRun } = await import("../src/shared/jobs.ts");
    const w = { place: "local" as const, credentials: [], repos: [], tools: ["node"] };
    expect(canRun(w, { tools: ["node"] })).toBe(true);
    expect(canRun(w, { tools: ["rust"] })).toBe(false);
    expect(canRun({ ...w, tools: ["node", "mise"] }, { tools: ["rust"] })).toBe(true);
    expect(canRun({ ...w, tools: undefined }, {})).toBe(true);
  });
});

describe("placement in claim", () => {
  const local = { ...mac, place: "local" as const };
  const sprite = { ...mac, place: "sprite" as const, repos: ["josh/fio"] };

  it("leaves a job for a fresh local worker, and lets a Sprite take it after the patience window", () => {
    const s = new JobStore(new DatabaseSync(":memory:"), { freshMs: 1000, patienceMs: 500 });
    s.touch("mac", local, 1000);
    const j = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 1000);
    expect(s.claim("box", sprite, 1100)).toBeUndefined();
    expect(s.claim("box", sprite, 1600)?.id).toBe(j.id);
  });

  it("gives a Sprite the job at once when no local worker can take it", () => {
    const s = new JobStore(new DatabaseSync(":memory:"), { freshMs: 1000, patienceMs: 500 });
    const k = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 1000);
    // No local worker seen at all.
    expect(s.claim("box", sprite, 1100)?.id).toBe(k.id);
    // A local worker that is full or stale does not hold a job back.
    const m = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 1200);
    s.touch("mac", { ...local, running: 2 }, 1200);
    expect(s.claim("box", sprite, 1250)?.id).toBe(m.id);
    const n = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 1300);
    s.touch("mac", local, 100);
    expect(s.claim("box", sprite, 1350)?.id).toBe(n.id);
    // Isolation goes to a Sprite only.
    const iso = s.enqueue(
      { project: "x", kind: "shell", input: {}, needs: { isolation: true } },
      1400,
    );
    s.touch("mac", local, 1400);
    expect(s.claim("mac", local, 1450)).toBeUndefined();
    expect(s.claim("box", sprite, 1450)?.id).toBe(iso.id);
  });
});

describe("worker details", () => {
  it("derives state and progress, scopes history per worker, and preserves offline observations", () => {
    const s = store();
    const worker = { ...mac, details: { name: "Mac", started_at: 100, platform: "darwin arm64" } };
    const failed = s.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 150);
    s.claim("mac", worker, 200);
    s.finish(failed.id, { error: "bad command" }, 300);
    s.record(
      { project: "josh/fio", kind: "restart", input: {}, needs: {} },
      { id: "mac", place: "local" },
      { error: "update failed" },
      350,
    );
    const running = s.enqueue(
      { project: "josh/fio", kind: "shell", input: { number: 77 }, needs: {} },
      400,
    );
    s.claim("mac", worker, 500);
    for (let i = 0; i < 510; i++)
      s.addEvents(running.id, [{ type: "progress", text: `step ${i}`, data: {} }], 600 + i);
    s.addEvents(running.id, [{ type: "usage", text: "usage", data: {} }], 1200);
    // Another worker's many results must not hide this one's history.
    for (let i = 0; i < 60; i++)
      s.record(
        { project: "other", kind: "shell", input: {}, needs: {} },
        { id: "other", place: "sprite" },
        { error: "other error" },
        1500,
      );
    const view = s.workerViews(2000)[0];
    expect(view).toMatchObject({
      state: "busy",
      uptime_ms: 1900,
      recent: { done: 0, failed: 2 },
      last_failure: { error: "update failed" },
    });
    expect(view?.history.map((j) => j.id)).toEqual([view?.restarts[0]?.id, failed.id]);
    expect(view?.current_jobs[0]).toMatchObject({
      id: running.id,
      elapsed_ms: 1500,
      last_progress: { text: "step 509" },
    });
    expect(s.workerViews(100_000)[0]).toMatchObject({
      state: "offline",
      uptime_ms: null,
      details: worker.details,
    });
    s.touch("mac", { ...worker, updating: true }, 100_001);
    expect(s.workerViews(100_002)[0]?.state).toBe("updating");
    s.cancel(running.id);
    s.touch("mac", worker, 100_003);
    expect(s.workerViews(100_004)[0]?.state).toBe("idle");
  });

  it("persists restart requests, stops placement, and clears them on a changed process start", () => {
    const db = new DatabaseSync(":memory:");
    const s = new JobStore(db);
    expect(() => s.requestRestart("missing", 100)).toThrow("not found");
    s.touch("old", mac, 100);
    expect(() => s.requestRestart("old", 101)).toThrow("upgrade");
    const worker = { ...mac, control_version: 1 as const, details: { started_at: 10 } };
    s.touch("mac", worker, 100);
    s.requestRestart("mac", 101);
    const reopened = new JobStore(db);
    expect(reopened.restartRequested("mac")).toBe(101);
    reopened.requestRestart("mac", 102);
    expect(reopened.restartRequested("mac")).toBe(101);
    reopened.enqueue({ project: "p", kind: "shell", input: {}, needs: {} }, 100);
    expect(reopened.claim("mac", worker, 103)).toBeUndefined();
    expect(reopened.workerViews(104)[0]?.state).toBe("updating");
    expect(reopened.claim("mac", { ...worker, details: { started_at: 5 } }, 106)).toBeDefined();
    expect(reopened.restartRequested("mac")).toBeNull();
    expect(() => reopened.requestRestart("mac", 100_000)).toThrow("offline");
  });
});
