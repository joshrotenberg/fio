import { describe, expect, it } from "vitest";
import { call, setTransport } from "../src/v2/api/client.ts";
import { fakeTransport } from "../src/v2/api/fake.ts";
import { parseRoute } from "../src/v2/lib/route.ts";

describe("v2 fake regia transport", () => {
  it("answers read ops with copies of the sample data", async () => {
    const t = fakeTransport(undefined, 0);
    const reply = await t.send({ op: "task/list", input: { stream: "adrs" } });
    expect(reply.ok).toBe(true);
    if (reply.ok) expect(reply.value.every((x) => x.stream === "adrs")).toBe(true);
  });

  it("reports an unknown op and bad input as errors, not throws", async () => {
    const t = fakeTransport(undefined, 0);
    const bad = await t.send({ op: "decision/decide", input: { id: "d-cli", option: "nope" } });
    expect(bad).toEqual({
      ok: false,
      error: { type: "invalid-input", message: "no option nope on d-cli" },
    });
  });

  it("deciding closes the waiting task and the stream stops needing you", async () => {
    setTransport(fakeTransport(undefined, 0));
    await call("decision/decide", { id: "d-cli", option: "later" });
    const tasks = await call("task/list", { stream: "regia" });
    expect(tasks.find((t) => t.decision === "d-cli")?.status).toBe("done");
    const streams = await call("stream/list", {});
    expect(streams.find((s) => s.id === "regia")?.state).toBe("moving");
  });
});

describe("v2 routes", () => {
  it("parses hash routes and falls back to home", () => {
    expect(parseRoute("#/stream/regia")).toEqual({ kind: "stream", id: "regia" });
    expect(parseRoute("#/context/adrs")).toEqual({ kind: "context", stream: "adrs" });
    expect(parseRoute("#/nope")).toEqual({ kind: "home" });
  });
});
