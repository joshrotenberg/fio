import { dependencyOf } from "../shared/dependencies.ts";
import { releaseTool } from "../shared/releases.ts";
import type { IssueSummary, PullSummary, RepoStatus } from "../shared/schema.ts";
import { type RepoOverrides, resolveSettings, type SettingKey } from "../shared/settings.ts";

/**
 * Whether a piece of repo work runs on its own, asks first, or is left alone. Pure, so the
 * rules are a table that tests can read. The reason lands in the job's decisions field and
 * on the proposal card, so a rule that annoys can be found and changed. The repo's settings
 * turn steps off, make them ask, or let them act; the fixed rules ask whatever they say.
 */

export const ACTIONS = [
  "rebase_dependency",
  "dependency_status",
  "implement_issue",
  "check_release",
  "regenerate_release",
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
  /** fio's own repo, owner/name. A merge there that changes how fio decides or deploys asks. */
  self_repo?: string;
  /** The repo's stored overrides; the defaults for its visibility fill the rest. */
  settings?: RepoOverrides;
};

/** The setting behind each step the person can change; release steps have none. */
export const STEP_SETTING: Partial<Record<Action, SettingKey>> = {
  implement_issue: "implement",
  check_pr: "check",
  review_pr: "review",
  address_review: "address",
  fix_checks: "fix",
  resolve_conflicts: "conflicts",
  ready_pr: "ready",
  merge_pr: "merge",
};

const RELEASE_ISSUE_TITLE = /\b(release|publish|version bump|bump version|changelog)\b/i;
const RELEASE_TITLE = /^(?:release\b|chore:\s*release\b|chore\(release\)(?=:|\s|$)|publish\b)/i;
const RELEASE_BRANCH = /^(release|publish)\//i;
// PullSummary has paths, not diffs, so any edit to these manifests counts for now.
const RELEASE_FILES =
  /(?:^|\/)(?:CHANGELOG\.md|CHANGES\.md|package\.json|Cargo\.toml|mix\.exs|pyproject\.toml|build\.zig\.zon)$/;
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
/** Files that give a PR reach in any repo: CI, deploy, and install scripts. */
const REACH_FILES = /^(\.github\/workflows\/|(.*\/)?(deploy|install|deploy-worker)\.sh$)/;
/**
 * In fio's own repo, the files that decide what fio does without asking, how it works, and how
 * it ships itself. fio changing these merges only with the person's OK.
 */
const SELF_RULE_FILES =
  /^(src\/server\/(decide|profiles|prompts|watch|deploy)\.ts|src\/worker\/(update|supervise)\.ts|skills\/|scripts\/|bb\.edn$|\.github\/)/;
const NOT_IMPLEMENTABLE = /\(epic\)|^(research|idea|spike|question)\b|exploration/i;
const SCOPED_SIZES = ["size/small", "size/medium"];

function listFiles(files: string[]): string {
  const shown = files.slice(0, 3).join(", ");
  return files.length > 3 ? `${shown} and ${files.length - 3} more` : shown;
}

export function decide(action: Action, ctx: DecideContext): Decision {
  const { pull, issue } = ctx;
  const own = (author: string) => author === ctx.me || author === "";
  const text = `${pull?.title ?? issue?.title ?? ""}\n${pull?.body ?? ""}`;
  const labels = pull?.labels ?? issue?.labels ?? [];
  const settings = resolveSettings(ctx.settings ?? {}, ctx.repo.private);
  const key = STEP_SETTING[action];
  const mode = key ? String(settings[key]) : "act";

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
  const dependency = pull && dependencyOf(pull, ctx.me);
  if (dependency) {
    if (
      [
        "review_pr",
        "address_review",
        "fix_checks",
        "resolve_conflicts",
        "implement_issue",
        "check_release",
        "regenerate_release",
      ].includes(action)
    )
      return {
        verdict: "skip",
        rule: "dependency-agent",
        reason: "dependency updates use repository checks and bot regeneration",
      };
    if (action === "dependency_status")
      return {
        verdict: "skip",
        rule: "dependency-status",
        reason: `checks ${pull.checks}; ${pull.mergeable}`,
      };
    if (action === "check_pr")
      return {
        verdict: pull.checks === "none" ? "act" : "skip",
        rule: "dependency-check",
        reason: "dependency updates use CI, or repository checks when CI is absent",
      };
    if (action === "rebase_dependency")
      return {
        verdict: "act",
        rule: "dependency-rebase",
        reason: "ask the dependency bot to rebase this head",
      };
    if (action === "merge_pr") {
      if (
        pull.draft ||
        !["success", "none"].includes(pull.checks) ||
        pull.mergeable !== "mergeable" ||
        pull.review === "changes_requested"
      )
        return {
          verdict: "skip",
          rule: "dependency-wait",
          reason: "dependency update is not ready to merge",
        };
      const reach = pull.files.filter((f) => REACH_FILES.test(f));
      if (reach.length)
        return { verdict: "ask", rule: "reach-files", reason: `changes ${listFiles(reach)}` };
      if (dependency.major)
        return {
          verdict: "ask",
          rule: "dependency-major",
          reason: "dependency major version changes",
        };
      if (!dependency.versions.length)
        return {
          verdict: "ask",
          rule: "dependency-unknown",
          reason: "dependency version changes are unknown",
        };
    }
  }
  if (
    !dependency &&
    pull &&
    (pull.kind === "release" || (pull.kind !== "pull" && releaseTool(pull)))
  ) {
    if (
      [
        "resolve_conflicts",
        "fix_checks",
        "review_pr",
        "address_review",
        "regenerate_release",
      ].includes(action)
    )
      return {
        verdict: "skip",
        rule: "release-regenerate",
        reason: "generated release PR; regenerate it with its release tool",
      };
    if (action === "check_release")
      return {
        verdict: ctx.failed_attempts ? "ask" : "act",
        rule: "release-check",
        reason: "check versions, changelog coverage, CI, and semver",
      };
    if (action === "merge_pr")
      return {
        verdict: "ask",
        rule: "release-confirm",
        reason: "merging publishes a release; confirmation is always required",
      };
    if (action === "ready_pr")
      return { verdict: "act", rule: "release-ready", reason: "release check passed" };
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
  if (mode === "off") {
    return { verdict: "skip", rule: "setting-off", reason: `${key} is off in the repo's settings` };
  }
  if (ctx.failed_attempts >= 1) {
    return {
      verdict: "ask",
      rule: "failed-before",
      reason: `${ctx.failed_attempts} earlier attempt(s) failed`,
    };
  }
  if (
    !dependency &&
    ((pull
      ? RELEASE_TITLE.test(pull.title) ||
        RELEASE_BRANCH.test(pull.branch) ||
        labels.includes("release") ||
        pull.files.some((f) => RELEASE_FILES.test(f))
      : RELEASE_ISSUE_TITLE.test(issue?.title ?? "")) ||
      /BREAKING[ -]CHANGE\s*:/i.test(text))
  ) {
    return { verdict: "ask", rule: "release", reason: "looks release-bearing" };
  }
  if (
    !dependency &&
    REACH_TEXT.test(text) &&
    !["review_pr", "ready_pr", "check_pr"].includes(action)
  ) {
    return { verdict: "ask", rule: "reach", reason: "touches CI, secrets, deploy, or permissions" };
  }
  if (pull && action === "merge_pr") {
    const full = `${ctx.repo.owner}/${ctx.repo.name}`;
    const selfRules =
      ctx.self_repo && full === ctx.self_repo
        ? pull.files.filter((f) => SELF_RULE_FILES.test(f))
        : [];
    if (selfRules.length) {
      return {
        verdict: "ask",
        rule: "self-rules",
        reason: `changes how fio decides or ships itself: ${listFiles(selfRules)}`,
      };
    }
    const reach = pull.files.filter((f) => REACH_FILES.test(f));
    if (reach.length) {
      return { verdict: "ask", rule: "reach-files", reason: `changes ${listFiles(reach)}` };
    }
  }
  if (
    !dependency &&
    pull &&
    pull.additions + pull.deletions > settings.large_diff &&
    action === "merge_pr"
  ) {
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
      // Scoped: unattended implementation only for work that is marked urgent and bounded.
      if (
        mode === "scoped" &&
        !(labels.includes("p1") && SCOPED_SIZES.some((l) => labels.includes(l)))
      ) {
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
      if (!dependency && !own(pull.author)) {
        return { verdict: "ask", rule: "contributor-pr", reason: `PR by ${pull.author}` };
      }
      break;
    }
    case "merge_pr": {
      if (!pull) return { verdict: "skip", rule: "no-pr", reason: "no PR given" };
      if (!dependency && !own(pull.author)) {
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

  if (mode === "ask") {
    // A public repo's default asks keep their old rule name, so the reason reads the same.
    return !ctx.repo.private && key && ctx.settings?.[key] === undefined
      ? { verdict: "ask", rule: "public-repo", reason: "public repo; the settings can change it" }
      : { verdict: "ask", rule: "setting-ask", reason: `${key} asks in the repo's settings` };
  }

  return {
    verdict: "act",
    rule: "default",
    reason: dependency
      ? ctx.repo.private
        ? "dependency update on a private repo"
        : "dependency update; the repo's settings act"
      : ctx.repo.private
        ? "own work on a private repo"
        : "own work; the repo's settings act",
  };
}
