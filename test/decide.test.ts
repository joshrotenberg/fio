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

describe("release signals", () => {
  it("does not hold conflict work for the description from joshrotenberg/fio#98", () => {
    expect(
      decide("resolve_conflicts", {
        ...base,
        pull: pull(98, {
          title: "feat: group Needs you cards and clarify questions and failures",
          body: "The merge from main preserves the worker panel, release details and filtering, and watch-loop error messages.",
          files: ["src/client/components/Home.tsx", "test/dashboard-chat.test.tsx"],
        }),
      }),
    ).toMatchObject({ verdict: "act", rule: "default" });
  });

  it.each(["release", "publish", "version bump", "bump version", "changelog"])(
    "ignores %s in ordinary PR descriptions and feature titles",
    (word) => {
      expect(
        decide("merge_pr", {
          ...base,
          pull: pull(1, { title: `feat: show ${word} details`, body: `Adds ${word} details.` }),
        }),
      ).toMatchObject({ verdict: "act", rule: "default" });
    },
  );

  it.each([
    "release",
    "release v0.12.2",
    "chore: release v0.12.2",
    "chore(release): v0.12.2",
    "publish v0.12.2",
    "Release v0.12.2",
  ])("asks for the release title %s", (title) => {
    expect(decide("merge_pr", { ...base, pull: pull(400, { title }) })).toMatchObject({
      verdict: "ask",
      rule: "release",
    });
  });

  it.each(["release/v0.12.2", "publish/v0.12.2", "Release/v0.12.2"])(
    "asks for the release branch %s",
    (branch) => {
      expect(decide("merge_pr", { ...base, pull: pull(1, { branch }) })).toMatchObject({
        verdict: "ask",
        rule: "release",
      });
    },
  );

  it("asks for the release label", () => {
    expect(decide("merge_pr", { ...base, pull: pull(1, { labels: ["release"] }) })).toMatchObject({
      verdict: "ask",
      rule: "release",
    });
  });

  it.each([
    "CHANGELOG.md",
    "CHANGES.md",
    "package.json",
    "Cargo.toml",
    "mix.exs",
    "pyproject.toml",
    "build.zig.zon",
  ])("asks for changed %s files at the root or in a package", (file) => {
    for (const path of [file, `packages/example/${file}`]) {
      expect(decide("merge_pr", { ...base, pull: pull(1, { files: [path] }) })).toMatchObject({
        verdict: "ask",
        rule: "release",
      });
    }
  });

  it("ignores similar names without a release prefix or a matching file name", () => {
    expect(
      decide("merge_pr", {
        ...base,
        pull: pull(1, {
          title: "chore(releases): improve the panel",
          branch: "feat/release/details",
          labels: ["area/release"],
          files: ["docs/CHANGELOG.md.example", "test/package.json.ts", "not-Cargo.toml"],
        }),
      }),
    ).toMatchObject({ verdict: "act", rule: "default" });
  });

  it.each(["release", "publish", "version bump", "bump version", "changelog"])(
    "keeps checking issue titles for %s",
    (word) => {
      expect(
        decide("implement_issue", { ...base, issue: issue({ title: `fix: ${word} details` }) }),
      ).toMatchObject({ verdict: "ask", rule: "release" });
    },
  );

  it("does not apply the PR release label rule to issues", () => {
    expect(
      decide("implement_issue", {
        ...base,
        issue: issue({ labels: ["p1", "size/small", "release"] }),
      }),
    ).toMatchObject({ verdict: "act", rule: "default" });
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

describe("dependency bot decisions", () => {
  const dependency = pull(10, {
    author: "dependabot[bot]",
    title: "chore(deps): bump hono from 4.1.0 to 4.2.0",
    branch: "dependabot/npm/hono-4.2.0",
    files: ["package.json", "package-lock.json"],
    body: "Release notes\nChangelog\nGenerated by release-please\nBREAKING CHANGE: upstream notes",
  });

  it.each(["dependabot", "dependabot[bot]", "renovate", "renovate[bot]"])(
    "recognizes author %s and ignores release heuristics",
    (author) => {
      expect(
        decide("merge_pr", { ...base, pull: { ...dependency, author, branch: "bot-update" } }),
      ).toMatchObject({ verdict: "act", rule: "default" });
    },
  );

  it.each(["dependabot/npm/pkg", "renovate/pkg"])("recognizes branch %s", (branch) => {
    expect(
      decide("merge_pr", { ...base, pull: { ...dependency, author: "someone", branch } }).verdict,
    ).toBe("act");
  });

  it.each([
    "review_pr",
    "address_review",
    "fix_checks",
    "resolve_conflicts",
    "implement_issue",
  ] as const)("never runs %s", (action) => {
    expect(decide(action, { ...base, pull: dependency }).verdict).toBe("skip");
  });

  it("uses repository checks only without CI, including public repos", () => {
    expect(decide("check_pr", { ...base, pull: dependency }).verdict).toBe("skip");
    expect(
      decide("check_pr", {
        ...base,
        repo: repo("public", { private: false }),
        pull: { ...dependency, checks: "none" },
      }).verdict,
    ).toBe("act");
  });

  it("asks for major and workflow updates independently of visibility", () => {
    for (const privateRepo of [true, false]) {
      const ctx = { ...base, repo: repo("fio", { private: privateRepo }) };
      expect(
        decide("merge_pr", {
          ...ctx,
          pull: { ...dependency, title: "bump hono from 3.1.8 to 4.0.0" },
        }),
      ).toMatchObject({ verdict: "ask", rule: "dependency-major" });
      expect(
        decide("merge_pr", {
          ...ctx,
          pull: { ...dependency, files: [".github/workflows/ci.yml"] },
        }),
      ).toMatchObject({ verdict: "ask", rule: "reach-files" });
    }
  });

  it("asks separately for grouped majors and unknown versions on every visibility", () => {
    for (const privateRepo of [true, false]) {
      const ctx = { ...base, repo: repo("fio", { private: privateRepo }) };
      const grouped = {
        ...dependency,
        title: "Bump the npm_and_yarn group across 1 directory with 2 updates",
        body: "Updates `hono` from 4.1.0 to 4.2.0\nUpdates `vite` from 5.4.0 to 6.0.1",
      };
      expect(decide("merge_pr", { ...ctx, pull: grouped })).toMatchObject({
        verdict: "ask",
        rule: "dependency-major",
      });
      expect(
        decide("merge_pr", { ...ctx, pull: { ...grouped, body: "No version details" } }),
      ).toMatchObject({
        verdict: "ask",
        rule: "dependency-unknown",
      });
    }
  });

  it("ignores permissions and secrets in upstream dependency notes", () => {
    for (const privateRepo of [true, false]) {
      expect(
        decide("merge_pr", {
          ...base,
          repo: repo("fio", { private: privateRepo }),
          pull: {
            ...dependency,
            body: "fix: respect file permissions in dev server; redact secrets",
          },
        }),
      ).toMatchObject({
        verdict: privateRepo ? "act" : "ask",
        rule: privateRepo ? "default" : "public-repo",
      });
    }
  });

  it.each(["pending", "failure"] as const)("does not merge %s checks", (checks) => {
    expect(decide("merge_pr", { ...base, pull: { ...dependency, checks } }).verdict).toBe("skip");
  });

  it.each(["unknown", "conflicting"] as const)("does not merge a %s head", (mergeable) => {
    expect(decide("merge_pr", { ...base, pull: { ...dependency, mergeable } }).verdict).toBe(
      "skip",
    );
  });

  it("preserves blocked labels and human change requests", () => {
    expect(decide("merge_pr", { ...base, pull: { ...dependency, labels: ["blocked"] } }).rule).toBe(
      "blocked-label",
    );
    expect(
      decide("merge_pr", { ...base, pull: { ...dependency, review: "changes_requested" } }).verdict,
    ).toBe("skip");
  });
});
