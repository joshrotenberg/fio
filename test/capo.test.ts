import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runCapo } from "../src/server/agents/capo.ts";
import { Store } from "../src/server/db.ts";
import type { StreamEvent, StreamRequest } from "../src/server/providers/types.ts";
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

  it("stores an assistant message with the error when the provider fails", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([]);
    provider.stream = async function* (req: StreamRequest): AsyncIterable<StreamEvent> {
      provider.requests.push(req);
      yield text("Half a ");
      yield call("c1", "echo", { what: "x" });
      yield text("and more");
      throw new Error("overloaded");
    };
    const events: ChatEvent[] = [];
    const last = await runCapo(
      { provider, tools: [echo], store, system: async () => "" },
      "hi",
      (e) => events.push(e),
    );
    expect(events.map((e) => e.type)).toEqual(["user", "text", "tool_call", "text", "assistant"]);
    const stored = store.list();
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"]);
    // The partial tool call is dropped so the history never holds a call without a result.
    expect(last.parts).toEqual([
      {
        type: "text",
        text: "Half a and more\n\n(the turn failed: overloaded)",
        turn_error: "overloaded",
      },
    ]);
    expect(stored[1]).toEqual(last);
  });

  it("keeps failure text in the context of the next turn", async () => {
    const store = new Store(":memory:");
    const deps = { store, tools: [], system: async () => "" };
    await runCapo({ ...deps, provider: new FakeProvider([]) }, "hi", () => {});
    const provider = new FakeProvider([[text("Recovered"), done()]]);
    await runCapo({ ...deps, provider }, "try again", () => {});
    expect(JSON.stringify(provider.requests[0])).toContain(
      "(the turn failed: no scripted turn left)",
    );
  });

  it("stores a note when the system prompt cannot be built", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([]);
    const system = async () => {
      throw new Error("no dashboard");
    };
    await runCapo({ provider, tools: [], store, system }, "hi", () => {});
    expect(store.list().map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(store.list()[1]?.parts).toEqual([
      { type: "text", text: "(the turn failed: no dashboard)", turn_error: "no dashboard" },
    ]);
    expect(provider.requests).toEqual([]);
  });

  it("says the turn was stopped when it is aborted", async () => {
    const store = new Store(":memory:");
    const abort = new AbortController();
    const provider = new FakeProvider([]);
    provider.stream = async function* (): AsyncIterable<StreamEvent> {
      yield text("Starting");
      abort.abort();
      throw new Error("aborted");
    };
    await runCapo(
      { provider, tools: [], store, system: async () => "" },
      "hi",
      () => {},
      abort.signal,
    );
    expect(store.list().at(-1)?.parts).toEqual([
      { type: "text", text: "Starting\n\n(stopped before the reply finished)" },
    ]);
  });

  it("says the turn was stopped when the stream ends normally after an abort", async () => {
    const store = new Store(":memory:");
    const abort = new AbortController();
    const provider = new FakeProvider([]);
    provider.stream = async function* (): AsyncIterable<StreamEvent> {
      yield text("Starting");
      abort.abort();
      yield done();
    };
    await runCapo(
      { provider, tools: [], store, system: async () => "" },
      "hi",
      () => {},
      abort.signal,
    );
    expect(store.list().map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(store.list().at(-1)?.parts).toEqual([
      { type: "text", text: "Starting\n\n(stopped before the reply finished)" },
    ]);
  });

  it("keeps finished tool rounds and notes the failure after them", async () => {
    const store = new Store(":memory:");
    const provider = new FakeProvider([
      [text("Looking"), call("c1", "echo", { what: "hi" }), done("tool_calls")],
    ]);
    await runCapo({ provider, tools: [echo], store, system: async () => "" }, "hi", () => {});
    expect(store.list().map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(store.list().at(-1)?.parts).toEqual([
      {
        type: "text",
        text: "(the turn failed: no scripted turn left)",
        turn_error: "no scripted turn left",
      },
    ]);
  });

  it("records a reply and shows the model the quoted text ahead of it", async () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "what is open on fio?" }]);
    const answer = store.add("assistant", [
      { type: "text", text: "Three issues:\n#13 quoted\nreplies" },
    ]);
    const provider = new FakeProvider([[text("ok"), done()]]);
    await runCapo(
      { provider, tools: [], store, system: async () => "" },
      { text: "start on the first one", reply_to: answer.id },
      () => {},
    );
    const reply = store.list().at(-2);
    expect(reply?.reply_to).toBe(answer.id);
    // Stored as typed; the quote is added only for the model.
    expect(reply?.parts).toEqual([{ type: "text", text: "start on the first one" }]);
    expect(provider.requests[0]?.messages.at(-1)?.parts).toEqual([
      {
        type: "text",
        text: '[Replying to your earlier message: "Three issues: #13 quoted replies"]\n\nstart on the first one',
      },
    ]);
  });

  it("shows the model a reaction on its reply without storing it in the text", async () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "what is open on fio?" }]);
    const answer = store.add("assistant", [
      { type: "tool_call", id: "c1", name: "t", input: {} },
      { type: "text", text: "Three issues." },
    ]);
    store.react(answer.id, "+1");
    const mine = store.add("user", [{ type: "text", text: "thanks" }]);
    store.react(mine.id, "+1");
    const provider = new FakeProvider([[text("ok"), done()]]);
    await runCapo({ provider, tools: [], store, system: async () => "" }, "next", () => {});
    const history = provider.requests[0]?.messages ?? [];
    expect(history[1]?.parts).toEqual([
      { type: "tool_call", id: "c1", name: "t", input: {} },
      {
        type: "text",
        text: "[The person reacted to this reply with a thumbs up]\n\nThree issues.",
      },
    ]);
    // Only replies from the capo carry the note.
    expect(history[2]?.parts).toEqual([{ type: "text", text: "thanks" }]);
    expect(store.get(answer.id)?.parts.at(-1)).toEqual({ type: "text", text: "Three issues." });
  });
});

describe("native tool budget", () => {
  const cycles = (n: number) => ({
    capabilities: { tools: true, json: false },
    id: "native",
    model: "m",
    async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
      for (let i = 0; i < n; i++) {
        if (req.signal?.aborted) break;
        yield {
          type: "tool_done",
          id: `t${i}`,
          name: "echo",
          input: {},
          content: "x",
          is_error: false,
        };
        await new Promise((r) => setTimeout(r, 1));
      }
      yield { type: "done", stop: "end", usage: { input_tokens: 0, output_tokens: 0 } };
    },
    async json(): Promise<never> {
      throw new Error("no");
    },
  });

  it("stops a stream that makes more sequential tool calls than the budget", async () => {
    const store = new Store(":memory:");
    const last = await runCapo(
      { provider: cycles(10), tools: [echo], store, system: async () => "s", maxNativeCalls: 3 },
      "go",
      () => {},
    );
    const results = store.list().flatMap((m) => m.parts.filter((p) => p.type === "tool_result"));
    // The call that went over is reported by the bridge as refused, and recorded as such.
    expect(results).toHaveLength(4);
    expect(JSON.stringify(last.parts)).toContain("tool-call budget");
  });

  it("does not start the provider after a cancellation while the prompt was prepared", async () => {
    const store = new Store(":memory:");
    const ctl = new AbortController();
    let started = false;
    const provider = {
      ...cycles(0),
      async *stream(_req: StreamRequest): AsyncIterable<StreamEvent> {
        started = true;
        yield { type: "done", stop: "end", usage: { input_tokens: 0, output_tokens: 0 } };
      },
    };
    await runCapo(
      {
        provider,
        tools: [echo],
        store,
        system: async () => {
          ctl.abort();
          return "s";
        },
      },
      "go",
      () => {},
      ctl.signal,
    );
    expect(started).toBe(false);
  });

  it("stops a stream that runs past its deadline", async () => {
    const store = new Store(":memory:");
    const provider = {
      ...cycles(0),
      async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
        await new Promise((r) => req.signal?.addEventListener("abort", r));
        yield { type: "done", stop: "end", usage: { input_tokens: 0, output_tokens: 0 } };
      },
    };
    const last = await runCapo(
      { provider, tools: [echo], store, system: async () => "s", streamTimeoutMs: 20 },
      "go",
      () => {},
    );
    expect(JSON.stringify(last.parts)).toContain("time limit");
  });
});
