import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JobStore } from "../src/server/jobs.ts";
import { Sprites } from "../src/server/sprites.ts";

const worker = (place: "local" | "sprite", running = 0) => ({
  place,
  kinds: ["shell"],
  credentials: ["gh"],
  repos: ["josh/fio"],
  max_jobs: 1,
  running,
  cpus: 1,
  free_mb: 1,
  wait_ms: 0,
});

describe("Sprites.wakeIfNeeded", () => {
  it("wakes a sleeping Sprite only when queued work has no live worker, once per window", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"), { freshMs: 1000 });
    const woken: string[] = [];
    const s = new Sprites({
      names: ["box"],
      wakeMs: 1000,
      wake: async (n) => {
        woken.push(n);
      },
    });
    expect(await s.wakeIfNeeded(jobs, 1000)).toEqual([]);
    jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} }, 1000);
    jobs.touch("mac", worker("local"), 1000);
    expect(await s.wakeIfNeeded(jobs, 1100)).toEqual([]);
    jobs.touch("mac", worker("local", 1), 1200);
    expect(await s.wakeIfNeeded(jobs, 1300)).toEqual(["box"]);
    expect(await s.wakeIfNeeded(jobs, 1400)).toEqual([]);
    expect(await s.wakeIfNeeded(jobs, 2400)).toEqual(["box"]);
    // Once the Sprite's worker is live, no more wakes.
    jobs.touch("box", worker("sprite"), 2500);
    expect(await s.wakeIfNeeded(jobs, 2600)).toEqual([]);
    expect(s.list()[0]).toMatchObject({ name: "box", last_wake: 2400, last_error: null });
  });

  it("records a failed wake", async () => {
    const jobs = new JobStore(new DatabaseSync(":memory:"), { freshMs: 1000 });
    jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: { isolation: true } }, 1000);
    const s = new Sprites({
      names: ["box"],
      wake: async () => {
        throw new Error("no sprite");
      },
    });
    expect(await s.wakeIfNeeded(jobs, 1100)).toEqual([]);
    expect(s.list()[0]?.last_error).toBe("no sprite");
  });
});
