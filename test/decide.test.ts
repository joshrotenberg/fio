import { describe, expect, it } from "vitest";
import { type DecideContext, decide } from "../src/server/decide.ts";
import { pull, repo } from "./fakes.ts";

const base: DecideContext = {
  me: "josh",
  repo: repo("fio"),
  active_jobs: 0,
  failed_attempts: 0,
};
const issue = (extra = {}) => ({
  number: 5,
  title: "feat: a thing",
  url: "",
  author: "josh",
  labels: ["p1", "size/small"],
  linked_prs: [],
  updated_at: "",
  ...extra,
});

describe("decide", () => {
  it.each([
    ["own issue on a private repo", "implement_issue", { issue: issue() }, "act", "default"],
    [
      "contributor issue",
      "implement_issue",
      { issue: issue({ author: "ann" }) },
      "ask",
      "contributor-issue",
    ],
    [
      "blocked label",
      "implement_issue",
      { issue: issue({ labels: ["status/blocked"] }) },
      "skip",
      "blocked-label",
    ],
    [
      "depends on text",
      "implement_issue",
      { issue: issue({ title: "feat: x, depends on #3" }) },
      "skip",
      "blocked-text",
    ],
    [
      "bold label with colon inside, on a pull",
      "merge_pr",
      { pull: pull(1, { body: "**Blocked by:** #12" }) },
      "skip",
      "blocked-text",
    ],
    [
      "list item with bold label and cross-repo reference, on a pull",
      "merge_pr",
      { pull: pull(1, { body: "- **Depends on:** joshrotenberg/fio#60" }) },
      "skip",
      "blocked-text",
    ],
    [
      "public repo",
      "implement_issue",
      { repo: repo("pub", { private: false }), issue: issue() },
      "ask",
      "public-repo",
    ],
    [
      "public repo review still acts",
      "review_pr",
      { repo: repo("pub", { private: false }), pull: pull(1) },
      "act",
      "default",
    ],
    [
      "release title",
      "merge_pr",
      { pull: pull(1, { title: "chore: release 1.2.0" }) },
      "ask",
      "release",
    ],
    [
      "touches workflows",
      "fix_checks",
      { pull: pull(1, { body: "edits .github/workflows/ci.yml" }) },
      "ask",
      "reach",
    ],
    [
      "large merge",
      "merge_pr",
      { pull: pull(1, { additions: 900, deletions: 100 }) },
      "ask",
      "large-diff",
    ],
    [
      "merge in fio that changes its rules",
      "merge_pr",
      { self_repo: "josh/fio", pull: pull(1, { files: ["src/server/decide.ts", "README.md"] }) },
      "ask",
      "self-rules",
    ],
    [
      "merge in fio that changes its work style",
      "merge_pr",
      { self_repo: "josh/fio", pull: pull(1, { files: ["skills/work-style.md"] }) },
      "ask",
      "self-rules",
    ],
    [
      "merge in fio that changes only the client",
      "merge_pr",
      { self_repo: "josh/fio", pull: pull(1, { files: ["src/client/App.tsx"] }) },
      "act",
      "default",
    ],
    [
      "merge elsewhere of a file named like a rule",
      "merge_pr",
      { self_repo: "josh/other", pull: pull(1, { files: ["src/server/decide.ts"] }) },
      "act",
      "default",
    ],
    [
      "review in fio of a PR that changes its rules",
      "review_pr",
      { self_repo: "josh/fio", pull: pull(1, { files: ["src/server/decide.ts"] }) },
      "act",
      "default",
    ],
    [
      "merge that changes a workflow",
      "merge_pr",
      { pull: pull(1, { files: [".github/workflows/ci.yml"] }) },
      "ask",
      "reach-files",
    ],
    [
      "merge that changes a deploy script",
      "merge_pr",
      { pull: pull(1, { files: ["ops/deploy.sh"] }) },
      "ask",
      "reach-files",
    ],
    ["draft review", "review_pr", { pull: pull(1, { draft: true }) }, "act", "default"],
    ["draft merge", "merge_pr", { pull: pull(1, { draft: true }) }, "skip", "draft"],
    ["draft fix checks", "fix_checks", { pull: pull(1, { draft: true }) }, "act", "default"],
    ["contributor PR review", "review_pr", { pull: pull(1, { author: "ann" }) }, "act", "default"],
    [
      "contributor PR merge",
      "merge_pr",
      { pull: pull(1, { author: "ann", review: "approved" }) },
      "ask",
      "contributor-pr",
    ],
    [
      "merge with failing checks",
      "merge_pr",
      { pull: pull(1, { checks: "failure" }) },
      "skip",
      "checks",
    ],
    [
      "merge with conflicts",
      "merge_pr",
      { pull: pull(1, { mergeable: "conflicting" }) },
      "skip",
      "mergeable",
    ],
    [
      "merge after changes requested",
      "merge_pr",
      { pull: pull(1, { review: "changes_requested" }) },
      "skip",
      "changes-requested",
    ],
    ["own green PR", "merge_pr", { pull: pull(1) }, "act", "default"],
    ["failed before", "fix_checks", { pull: pull(1), failed_attempts: 1 }, "ask", "failed-before"],
  ] as const)("%s", (_name, action, extra, verdict, rule) => {
    const d = decide(action, { ...base, ...extra });
    expect([d.verdict, d.rule]).toEqual([verdict, rule]);
    expect(d.reason).toBeTruthy();
  });
});

describe("blockedByText", () => {
  it("matches dependency statements that point at an issue or PR", async () => {
    const { blockedByText } = await import("../src/server/decide.ts");
    expect(blockedByText("feat: x, depends on #3", "")).toBe(true);
    expect(blockedByText("feat: x", "Blocked by #12")).toBe(true);
    expect(blockedByText("feat: x", "Summary\n\n- Depends on joshrotenberg/fio#60")).toBe(true);
    expect(
      blockedByText("feat: x", "**Waiting on** https://github.com/joshrotenberg/fio/pull/60"),
    ).toBe(true);
    expect(
      blockedByText("feat: x", "**Waiting on https://github.com/joshrotenberg/fio/pull/60"),
    ).toBe(true);
    expect(blockedByText("feat: x", "after: #7 lands")).toBe(true);
    expect(blockedByText("feat: x", "**Blocked by:** #12")).toBe(true);
    expect(blockedByText("feat: x", "- **Depends on:** joshrotenberg/fio#60")).toBe(true);
  });

  it("ignores the same words in ordinary description", async () => {
    const { blockedByText } = await import("../src/server/decide.ts");
    // fio#60 and fio#63, which the old rule skipped.
    expect(
      blockedByText(
        "feat: native tools",
        "the Watch panel stops showing a proposal for fio#4 after #53 merged it.",
      ),
    ).toBe(false);
    expect(
      blockedByText(
        "feat: bb health",
        "- **proposals**: open proposals waiting for you, and how old the oldest is.",
      ),
    ).toBe(false);
    expect(blockedByText("feat: x", "This depends on how the cache behaves.")).toBe(false);
    expect(blockedByText("fix: blocked by nothing", "")).toBe(false);
  });
});
