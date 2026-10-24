import { describe, expect, it } from "vitest";
import { foldFailures, jobKey, writeKey } from "../src/client/lib/failures.ts";

type X = { id: string; key: string; at: number; ok: boolean };
const fold = (xs: X[]) => foldFailures(xs, (x) => x);

describe("foldFailures", () => {
  it("folds repeated failures of one target into one with a count and the latest", () => {
    const out = fold([
      { id: "a", key: "merge|adrs|399", at: 1, ok: false },
      { id: "b", key: "merge|adrs|399", at: 3, ok: false },
      { id: "c", key: "merge|adrs|397", at: 2, ok: false },
    ]);
    expect(out.map((g) => [g.latest.id, g.count, g.first_at])).toEqual([
      ["b", 2, 1],
      ["c", 1, 2],
    ]);
  });

  it("drops failures that a later success on the same target settled", () => {
    const out = fold([
      { id: "a", key: "k", at: 1, ok: false },
      { id: "b", key: "k", at: 2, ok: true },
      { id: "c", key: "j", at: 1, ok: false },
    ]);
    expect(out.map((g) => g.latest.id)).toEqual(["c"]);
  });

  it("keeps a failure that came after the success", () => {
    const out = fold([
      { id: "a", key: "k", at: 1, ok: true },
      { id: "b", key: "k", at: 2, ok: false },
    ]);
    expect(out.map((g) => [g.latest.id, g.count])).toEqual([["b", 1]]);
  });
});

describe("keys", () => {
  it("matches a retried write apart from its pinned head", () => {
    expect(writeKey("merge_pull_request", { repo: "a/b", number: 3, sha: "x" })).toBe(
      writeKey("merge_pull_request", { number: 3, repo: "a/b", sha: "y" }),
    );
  });
  it("tells two different comments on one issue apart", () => {
    expect(writeKey("comment_on_issue", { repo: "a/b", number: 3, body: "one" })).not.toBe(
      writeKey("comment_on_issue", { repo: "a/b", number: 3, body: "two" }),
    );
  });
  it("matches the same watch action whichever harness ran it", () => {
    const j = { project: "a/b", input: { action: "review_pr", number: 3, harness: "codex" } };
    expect(jobKey({ ...j, kind: "codex" })).toBe(
      jobKey({ ...j, kind: "claude-code", input: { ...j.input, harness: "claude-code" } }),
    );
  });
});
