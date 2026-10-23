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
