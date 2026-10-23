import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { currentSummary, maybeSummarize } from "../src/server/agents/summarize.ts";
import { Store } from "../src/server/db.ts";
import type { Provider } from "../src/server/providers/types.ts";
import { RecordStore } from "../src/server/records.ts";

function fakeProvider(answers: string[]): Provider & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "fake",
    model: "fake",
    capabilities: { tools: false, json: true },
    prompts,
    async *stream() {},
    async json(req) {
      prompts.push(req.prompt);
      return {
        data: { summary: answers.shift() ?? "" } as never,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  };
}

describe("maybeSummarize", () => {
  it("summarizes the dropped span once it passes the threshold, folding the previous summary in", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(":memory:");
    const records = new RecordStore(db);
    for (let i = 1; i <= 30; i++)
      store.add(i % 2 ? "user" : "assistant", [
        { type: "text", text: `message ${i} ${"x".repeat(200)}` },
      ]);
    const provider = fakeProvider(["first summary", "second summary"]);
    const deps = {
      provider,
      records,
      threshold: 5,
      dropped: () => store.beforeContext(600),
      range: (a: number, b: number) => store.range(a, b),
    };
    // Budget 600 tokens keeps about the last 10 messages; the rest are dropped.
    expect(store.beforeContext(600).length).toBeGreaterThan(10);
    const first = await maybeSummarize(deps);
    expect(first?.summarized).toBeGreaterThan(5);
    expect(provider.prompts[0]).toContain("There is no summary yet.");
    expect(provider.prompts[0]).toContain("User: message 1 ");
    expect(currentSummary(records)).toEqual({ text: "first summary", upTo: first?.upTo });
    // Nothing new dropped: no second summary.
    expect(await maybeSummarize(deps)).toBeNull();
    // More messages push more out of the window; the next summary folds the first in.
    for (let i = 31; i <= 45; i++)
      store.add(i % 2 ? "user" : "assistant", [
        { type: "text", text: `message ${i} ${"y".repeat(200)}` },
      ]);
    const second = await maybeSummarize(deps);
    expect(second?.upTo).toBeGreaterThan(first?.upTo ?? 0);
    expect(provider.prompts[1]).toContain("Existing summary:\nfirst summary");
    expect(provider.prompts[1]).not.toContain("User: message 1 ");
    expect(currentSummary(records)?.text).toBe("second summary");
    expect(records.list({ kind: "summary" })).toHaveLength(2);
  });

  it("does nothing while everything fits in the window", async () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "hi" }]);
    const provider = fakeProvider([]);
    const out = await maybeSummarize({
      provider,
      records: new RecordStore(new DatabaseSync(":memory:")),
      dropped: () => store.beforeContext(60_000),
      range: (a, b) => store.range(a, b),
    });
    expect(out).toBeNull();
    expect(provider.prompts).toEqual([]);
  });
});
