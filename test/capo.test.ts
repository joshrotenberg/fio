import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runCapo } from "../src/server/agents/capo.ts";
import { Store } from "../src/server/db.ts";
import { tool } from "../src/server/tools.ts";
import type { ChatEvent } from "../src/shared/schema.ts";
import { call, done, FakeProvider, text } from "./fakes.ts";

const echo = tool(
  "echo",
  "Echoes",
  z.object({ what: z.string() }),
  async ({ what }) => `echo:${what}`,
);

describe("runCapo", () => {
  it("runs tool rounds, records every message, and streams events in order", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([
      [text("Looking"), call("c1", "echo", { what: "hi" }), done("tool_calls")],
      [text("It said "), text("echo:hi"), done()],
    ]);
    const events: ChatEvent[] = [];
    const last = await runCapo(
      { provider, tools: [echo], store, system: async () => "sys" },
      "say hi",
      (e) => events.push(e),
    );
    expect(events.map((e) => e.type)).toEqual([
      "user",
      "text",
      "tool_call",
      "assistant",
      "tool_result",
      "text",
      "text",
      "assistant",
    ]);
    expect(last.parts).toEqual([{ type: "text", text: "It said echo:hi" }]);
    expect(store.count()).toBe(4);
    const [, first, result] = store.list();
    expect(first?.parts).toEqual([
      { type: "text", text: "Looking" },
      { type: "tool_call", id: "c1", name: "echo", input: { what: "hi" } },
    ]);
    expect(result?.parts).toEqual([
      { type: "tool_result", call_id: "c1", name: "echo", content: "echo:hi", is_error: false },
    ]);
    // The second request carries the tool result back to the provider.
    expect(provider.requests[1]?.messages.at(-1)?.parts[0]?.type).toBe("tool_result");
    expect(provider.requests[0]?.system).toBe("sys");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(["echo"]);
  });

  it("returns tool errors to the model instead of failing the turn", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([
      [call("c1", "echo", { nope: 1 }), call("c2", "missing", {}), done("tool_calls")],
      [text("ok"), done()],
    ]);
    const events: ChatEvent[] = [];
    await runCapo({ provider, tools: [echo], store, system: async () => "" }, "go", (e) =>
      events.push(e),
    );
    const results = events.filter((e) => e.type === "tool_result");
    expect(results.map((r) => r.is_error)).toEqual([true, true]);
    expect(results[1]).toMatchObject({ summary: "unknown tool missing" });
  });

  it("sends no tools to a provider that cannot call them", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([[text("plain"), done()]], false);
    await runCapo({ provider, tools: [echo], store, system: async () => "" }, "hi", () => {});
    expect(provider.requests[0]?.tools).toEqual([]);
    expect(store.list().at(-1)?.parts).toEqual([{ type: "text", text: "plain" }]);
  });
});
