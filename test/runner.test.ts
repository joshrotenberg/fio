import { describe, expect, it } from "vitest";
import { LocalRunner, Runners } from "../src/server/runner/local.ts";
import type { JobEvent, Work } from "../src/server/runner/types.ts";

const defer = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const job = (id: string, body: Work<string>["body"], needs?: Work["needs"]): Work<string> => ({
  id,
  kind: "test",
  task: `task ${id}`,
  needs,
  body,
});

describe("LocalRunner", () => {
  it("runs a job, streams its events, and records it with place and status", async () => {
    const r = new LocalRunner({ maxJobs: 2, cpuCount: () => 8, freeMb: () => 4096 });
    const h = r.run(
      job("a", async ({ emit }) => {
        emit({ type: "progress", text: "half" });
        emit({ type: "text", text: "done" });
        return "ok";
      }),
    );
    const events: JobEvent[] = [];
    for await (const e of h.events) events.push(e);
    expect(events).toEqual([
      { type: "progress", text: "half" },
      { type: "text", text: "done" },
    ]);
    expect(await h.result).toBe("ok");
    expect(h.place).toBe("local");
    expect(r.list()[0]).toMatchObject({ id: "a", place: "local", status: "done", error: null });
    expect(r.capacity()).toMatchObject({ cpus: 8, free_mb: 4096, max_jobs: 2, running: 0 });
  });

  it("caps concurrency and queues the rest in order", async () => {
    const r = new LocalRunner({ maxJobs: 1 });
    const gate1 = defer<void>();
    const order: string[] = [];
    const h1 = r.run(
      job("1", async () => {
        order.push("1 start");
        await gate1.promise;
        return "1";
      }),
    );
    const h2 = r.run(
      job("2", async () => {
        order.push("2 start");
        return "2";
      }),
    );
    await new Promise((res) => setTimeout(res, 0));
    expect(r.capacity()).toMatchObject({ running: 1, queued: 1 });
    expect(r.list().map((j) => j.status)).toEqual(["running", "queued"]);
    gate1.resolve();
    expect(await h1.result).toBe("1");
    expect(await h2.result).toBe("2");
    expect(order).toEqual(["1 start", "2 start"]);
    expect(r.capacity()).toMatchObject({ running: 0, queued: 0 });
  });

  it("marks failures and cancellations, and frees the slot", async () => {
    const r = new LocalRunner({ maxJobs: 1 });
    const bad = r.run(
      job("bad", async () => {
        throw new Error("boom");
      }),
    );
    await expect(bad.result).rejects.toThrow("boom");
    expect(r.list()[0]).toMatchObject({ status: "failed", error: "boom" });

    const gate = defer<void>();
    const long = r.run(
      job("long", async ({ signal }) => {
        await gate.promise;
        if (signal.aborted) throw new Error("stopped");
        return "x";
      }),
    );
    const queued = r.run(job("queued", async () => "never"));
    queued.cancel();
    await expect(queued.result).rejects.toThrow("cancelled");
    long.cancel();
    gate.resolve();
    await expect(long.result).rejects.toThrow("stopped");
    expect(r.list().map((j) => [j.id, j.status])).toEqual([
      ["bad", "failed"],
      ["long", "cancelled"],
      ["queued", "cancelled"],
    ]);
    expect(r.capacity()).toMatchObject({ running: 0, queued: 0 });
  });

  it("refuses jobs whose needs it cannot meet", () => {
    const r = new LocalRunner({ credentials: ["gh"], repos: ["josh/fio"] });
    expect(r.can(undefined)).toBe(true);
    expect(r.can({ credentials: ["gh"], repos: ["josh/fio"] })).toBe(true);
    expect(r.can({ credentials: ["anthropic"] })).toBe(false);
    expect(r.can({ repos: ["josh/parole"] })).toBe(false);
    expect(r.can({ isolation: true })).toBe(false);
  });
});

describe("Runners", () => {
  it("places a job on the first local runner that can take it, else any able runner", async () => {
    const rs = new Runners();
    const local = new LocalRunner({ id: "mac", maxJobs: 1, credentials: ["gh"] });
    const other = new LocalRunner({ id: "other", maxJobs: 1 });
    rs.add(other);
    rs.add(local);
    expect(rs.place({ credentials: ["gh"] })?.id).toBe("mac");
    expect(rs.place(undefined)?.id).toBe("other");
    expect(rs.place({ isolation: true })).toBeUndefined();
    expect(() => rs.run(job("x", async () => "x", { isolation: true }))).toThrow("no runner");
    const h = rs.run(job("y", async () => "y", { credentials: ["gh"] }));
    expect(await h.result).toBe("y");
    expect(rs.jobs().map((j) => [j.id, j.runner])).toEqual([["y", "mac"]]);
  });
});
