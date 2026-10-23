import { describe, expect, it } from "vitest";
import { Store } from "../src/server/db.ts";

describe("Store", () => {
  it("appends and lists in order, with paging backwards", () => {
    const s = new Store(":memory:");
    for (let i = 1; i <= 5; i++) s.add("user", [{ type: "text", text: `m${i}` }]);
    expect(s.count()).toBe(5);
    expect(s.list({ limit: 2 }).map((m) => m.id)).toEqual([4, 5]);
    expect(s.list({ limit: 2, before: 4 }).map((m) => m.id)).toEqual([2, 3]);
  });

  it("keeps provider and usage on assistant messages", () => {
    const s = new Store(":memory:");
    const m = s.add("assistant", [{ type: "text", text: "hi" }], {
      provider: "fake",
      model: "fake-1",
      input_tokens: 12,
      output_tokens: 3,
    });
    expect(s.get(m.id)).toMatchObject({ provider: "fake", model: "fake-1", input_tokens: 12 });
  });

  it("context fits the budget and starts on a user text message", () => {
    const s = new Store(":memory:");
    s.add("user", [{ type: "text", text: "old question" }]);
    s.add("assistant", [{ type: "tool_call", id: "c1", name: "t", input: {} }]);
    s.add("user", [
      { type: "tool_result", call_id: "c1", name: "t", content: "x".repeat(400), is_error: false },
    ]);
    s.add("assistant", [{ type: "text", text: "old answer" }]);
    s.add("user", [{ type: "text", text: "new question" }]);
    // A small budget keeps only the tail, and never starts on the orphaned tool result.
    const tail = s.context(60);
    expect(tail[0]?.role).toBe("user");
    expect(tail[0]?.parts[0]).toMatchObject({ type: "text", text: "new question" });
    // A large budget keeps everything.
    expect(s.context(100_000)).toHaveLength(5);
  });
});
