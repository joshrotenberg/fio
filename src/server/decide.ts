import type { IssueSummary, PullSummary, RepoStatus } from "../shared/schema.ts";

/**
 * Whether a piece of repo work runs on its own, asks first, or is left alone. Pure, so the
 * rules are a table that tests can read. The reason lands in the job's decisions field and
 * on the proposal card, so a rule that annoys can be found and changed.
 */

export const ACTIONS = [
  "implement_issue",
  "check_pr",
  "review_pr",
  "address_review",
  "fix_checks",
  "resolve_conflicts",
  "ready_pr",
  "merge_pr",
] as const;
export type Action = (typeof ACTIONS)[number];

export type Verdict = "act" | "ask" | "skip";

export type Decision = { verdict: Verdict; rule: string; reason: string };

export type DecideContext = {
  /** The person's GitHub login. Their issues and PRs, and fio's, are "own". */
  me: string;
  repo: Pick<RepoStatus, "owner" | "name" | "private">;
  pull?: PullSummary;
  issue?: IssueSummary;
  /** Jobs already queued or running for this repo; the watch tick, not decide, limits them. */
  active_jobs: number;
  /** Earlier failed attempts at this same action on this number. */
  failed_attempts: number;
};

const RELEASE = /\b(release|publish|version bump|bump version|changelog)\b/i;
const RELEASE_BRANCH = /^(release|publish)\//i;
/**
 * A dependency statement that points at something: the phrase followed by an issue or PR
 * reference. Only the title and lines that start with the phrase count, so description that
 * mentions "after #53" or "waiting for you" in passing does not block anything.
 */
const REF = String.raw`(#\d+|[\w.-]+\/[\w.-]+#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+)`;
const DEPENDENCY =
  String.raw`(?:blocked (?:by|on)|depends on|waiting (?:on|for)|after)\s*(?:\*\*)?\s*:?\s*(?:\*\*)?\s*` +
  REF;
const BLOCKED_TITLE = new RegExp(String.raw`\b` + DEPENDENCY, "i");
const BLOCKED_LINE = new RegExp(String.raw`^\s*(?:[-*]\s*)?(?:\*\*)?` + DEPENDENCY, "im");

/** Whether a title or body says this waits on another issue or PR. */
export function blockedByText(title: string, body: string): boolean {
  return BLOCKED_TITLE.test(title) || BLOCKED_LINE.test(body);
}
const BLOCKED_LABELS = ["status/blocked", "blocked", "wontfix", "status/needs-review"];
const REACH_TEXT =
  /(\.github\/workflows|\bsecrets?\b|\bdeploy\.sh\b|\binstall\.sh\b|\bpermissions?\b)/i;
const LARGE_DIFF = 800;
const NOT_IMPLEMENTABLE = /\(epic\)|^(research|idea|spike|question)\b|exploration/i;
const SCOPED_SIZES = ["size/small", "size/medium"];

export function decide(action: Action, ctx: DecideContext): Decision {
  const { pull, issue } = ctx;
  const own = (author: string) => author === ctx.me || author === "";
  const text = `${pull?.title ?? issue?.title ?? ""}\n${pull?.body ?? ""}`;
  const labels = pull?.labels ?? issue?.labels ?? [];

  if (BLOCKED_LABELS.some((l) => labels.includes(l))) {
    return {
      verdict: "skip",
      rule: "blocked-label",
      reason: `labelled ${labels.find((l) => BLOCKED_LABELS.includes(l))}`,
    };
  }
  if (blockedByText(pull?.title ?? issue?.title ?? "", pull?.body ?? "")) {
    return {
      verdict: "skip",
      rule: "blocked-text",
      reason: "the title or body says it waits on something",
    };
  }
  if (
    pull?.draft &&
    ![
      "fix_checks",
      "resolve_conflicts",
      "check_pr",
      "review_pr",
      "address_review",
      "ready_pr",
    ].includes(action)
  ) {
    return { verdict: "skip", rule: "draft", reason: "still a draft" };
  }
  if (ctx.failed_attempts >= 1) {
    return {
      verdict: "ask",
      rule: "failed-before",
      reason: `${ctx.failed_attempts} earlier attempt(s) failed`,
    };
  }
  if (
    RELEASE.test(text) ||
    (pull && RELEASE_BRANCH.test(pull.branch)) ||
    labels.includes("release")
  ) {
    return { verdict: "ask", rule: "release", reason: "looks release-bearing" };
  }
  if (!ctx.repo.private && !["review_pr", "ready_pr", "check_pr"].includes(action)) {
    return { verdict: "ask", rule: "public-repo", reason: "public repo" };
  }
  if (REACH_TEXT.test(text) && !["review_pr", "ready_pr", "check_pr"].includes(action)) {
    return { verdict: "ask", rule: "reach", reason: "touches CI, secrets, deploy, or permissions" };
  }
  if (pull && pull.additions + pull.deletions > LARGE_DIFF && action === "merge_pr") {
    return {
      verdict: "ask",
      rule: "large-diff",
      reason: `${pull.additions + pull.deletions} lines changed`,
    };
  }

  switch (action) {
    case "implement_issue": {
      if (!issue) return { verdict: "skip", rule: "no-issue", reason: "no issue given" };
      if (NOT_IMPLEMENTABLE.test(issue.title) || labels.includes("epic")) {
        return {
          verdict: "skip",
          rule: "not-implementable",
          reason: "an epic, research, or exploration, not a task",
        };
      }
      if (!own(issue.author)) {
        return { verdict: "ask", rule: "contributor-issue", reason: `opened by ${issue.author}` };
      }
      // Unattended implementation only for work that is marked urgent and bounded.
      if (!(labels.includes("p1") && SCOPED_SIZES.some((l) => labels.includes(l)))) {
        return {
          verdict: "ask",
          rule: "unscoped",
          reason: "not labelled p1 with a small or medium size",
        };
      }
      break;
    }
    case "review_pr": {
      if (!pull) return { verdict: "skip", rule: "no-pr", reason: "no PR given" };
      break;
    }
    case "check_pr":
    case "fix_checks":
    case "resolve_conflicts":
    case "address_review":
    case "ready_pr": {
      if (!pull) return { verdict: "skip", rule: "no-pr", reason: "no PR given" };
      if (!own(pull.author)) {
        return { verdict: "ask", rule: "contributor-pr", reason: `PR by ${pull.author}` };
      }
      break;
    }
    case "merge_pr": {
      if (!pull) return { verdict: "skip", rule: "no-pr", reason: "no PR given" };
      if (!own(pull.author)) {
        return {
          verdict: "ask",
          rule: "contributor-pr",
          reason: `PR by ${pull.author}; merging someone else's work`,
        };
      }
      if (pull.checks !== "success" && pull.checks !== "none") {
        return { verdict: "skip", rule: "checks", reason: `checks ${pull.checks}` };
      }
      if (pull.mergeable !== "mergeable") {
        return { verdict: "skip", rule: "mergeable", reason: pull.mergeable };
      }
      if (pull.review === "changes_requested") {
        return { verdict: "skip", rule: "changes-requested", reason: "a review asked for changes" };
      }
      break;
    }
  }

  return { verdict: "act", rule: "default", reason: "own work on a private repo" };
}
