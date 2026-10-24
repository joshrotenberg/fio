import { describe, expect, it } from "vitest";
import { actionContext, jobContext } from "../src/client/lib/discussion.ts";
import { renderSpan } from "../src/server/agents/summarize.ts";
import { Store } from "../src/server/db.ts";
import { ItemContext } from "../src/shared/schema.ts";
import { actions, baseJob } from "./dashboard-fixtures.ts";

describe("dashboard context", () => {
  it("bounds large snapshots while retaining identity, links, error, and report", () => {
    const context = jobContext({ ...baseJob, input: { number: 3, prompt: "x".repeat(30000) } });
    expect(ItemContext.safeParse(context).success).toBe(true);
    for (const text of [
      baseJob.id,
      "josh/fio",
      "Number: 3",
      "full error details",
      "Done: Work completed",
      "https://github.com/josh/fio/issues/3",
    ])
      expect(context.text).toContain(text);
    const action = actions[0];
    if (!action) throw new Error("Missing action fixture");
    expect(
      ItemContext.safeParse(
        actionContext({ ...action, input: { ...action.input, body: "x".repeat(30000) } }),
      ).success,
    ).toBe(true);
  });

  it("counts snapshots against the context budget and includes them in summaries", () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "earlier" }]);
    const before = store.contextTokens();
    const context = { title: "josh/fio#7", text: "report ".repeat(1000) };
    const latest = store.add("user", [{ type: "text", text: "discuss" }], { context });
    expect(store.contextTokens() - before).toBeGreaterThan(1000);
    expect(store.context(1000).map((m) => m.id)).toEqual([latest.id]);
    const summary = renderSpan([latest]);
    expect(summary).toContain(context.title);
    expect(summary).toContain(context.text);
    store.close();
  });
});
