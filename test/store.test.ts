import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

  it("counts attachment contents toward the context budget without embedding them", () => {
    const s = new Store(":memory:");
    s.add("user", [
      { type: "text", text: "read this" },
      {
        type: "document",
        id: "00000000-0000-4000-8000-000000000001",
        name: "large.txt",
        media_type: "text/plain",
        bytes: 20000,
      },
    ]);
    s.add("assistant", [{ type: "text", text: "Read." }]);
    const latest = s.add("user", [{ type: "text", text: "Next question" }]);
    expect(s.contextTokens()).toBeGreaterThan(5000);
    expect(s.context(1000)).toEqual([latest]);
    expect(s.context(10000)).toHaveLength(3);
    s.close();
  });

  it("keeps reply_to on a reply", () => {
    const s = new Store(":memory:");
    const first = s.add("assistant", [{ type: "text", text: "a" }]);
    const reply = s.add("user", [{ type: "text", text: "b" }], { reply_to: first.id });
    expect(s.get(reply.id)?.reply_to).toBe(first.id);
    expect(first.reply_to).toBeNull();
  });

  it("sets and clears a reaction, and says when there is no message", () => {
    const s = new Store(":memory:");
    const m = s.add("assistant", [{ type: "text", text: "a" }]);
    expect(m.reaction).toBeNull();
    expect(s.react(m.id, "+1")?.reaction).toBe("+1");
    expect(s.list()[0]?.reaction).toBe("+1");
    expect(s.react(m.id, null)?.reaction).toBeNull();
    expect(s.react(999, "+1")).toBeUndefined();
  });

  it("adds reply and dashboard context columns to an older database", () => {
    const path = join(mkdtempSync(join(tmpdir(), "fio-store-")), "fio.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY, role TEXT NOT NULL, parts TEXT NOT NULL, provider TEXT,
      model TEXT, input_tokens INTEGER, output_tokens INTEGER, created_at INTEGER NOT NULL)`);
    old.exec(`INSERT INTO messages (role, parts, created_at) VALUES ('user', '[]', 1)`);
    old.close();
    const s = new Store(path);
    expect(s.get(1)?.reply_to).toBeNull();
    expect(s.get(1)?.reaction).toBeNull();
    expect(s.react(1, "+1")?.reaction).toBe("+1");
    expect(s.add("user", [], { reply_to: 1 }).reply_to).toBe(1);
    const context = { title: "josh/fio", text: "Repo: josh/fio" };
    const message = s.add("user", [{ type: "text", text: "discuss" }], { context });
    s.close();
    const reopened = new Store(path);
    expect(reopened.get(message.id)?.context).toEqual(context);
    expect(reopened.get(1)?.context).toBeUndefined();
    reopened.close();
  });
});
