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
