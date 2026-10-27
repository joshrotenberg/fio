import type { Job } from "../shared/jobs.ts";
import { type ProposalContext, proposalGuidance, proposalTask } from "../shared/proposals.ts";
import type { IssueSummary, PullSummary, RepoStatus } from "../shared/schema.ts";
import { MERGE_METHODS } from "./github.ts";
import type { Candidate, Check, Review } from "./watch.ts";

/** Uses the tick's existing snapshot and records, without another GitHub lookup. */
export function proposalContext(
  c: Candidate,
  o: {
    me: string;
    now: number;
    pull?: PullSummary;
    issue?: IssueSummary;
    check?: Check;
    review?: Review;
    reviews?: Review[];
    jobs: Job[];
    resident: boolean;
  },
): ProposalContext {
  const item = o.pull ?? o.issue;
  const guidance = proposalGuidance(c.action, c.decision.rule, c.decision.reason);
  if (!item)
    return {
      ...guidance,
      observed_at: o.now,
      sha: c.sha,
      summary: "Target details unavailable.",
      facts: [],
      recommendation: null,
      related: [],
    };
  const bot = item.author_type === "Bot" || /\[bot\]$/.test(item.author);
  const association = item.author_association?.toLowerCase().replaceAll("_", " ");
  const role = !item.author
    ? "author unavailable"
    : bot
      ? "bot"
      : item.author === o.me
        ? (association ?? "your account")
        : ["owner", "member", "collaborator"].includes(association ?? "")
          ? association
          : `contributor (${association ?? "association unknown"})`;
  const kind = c.release ? "Release" : itemKind(item, o.pull);
  const size = o.pull
    ? `+${o.pull.additions}/-${o.pull.deletions}, ${o.pull.changed_files !== undefined ? `${o.pull.changed_files} files` : o.pull.files.length ? `${o.pull.files.length} listed files` : "file count unavailable"}`
    : item.labels.length
      ? item.labels.join(", ")
      : "no labels";
  const facts = [
    `Author: ${item.author || "unknown"} (${role}).`,
    `Labels: ${item.labels.join(", ") || "none"}.`,
    item.created_at
      ? `Opened ${item.created_at} (${age(item.created_at, o.now)}).`
      : "Creation time unavailable.",
    `Last updated: ${item.updated_at || "unknown"}.`,
  ];
  let recommendation: ProposalContext["recommendation"] = null;
  if (o.pull) {
    const p = o.pull;
    facts.push(
      `${p.draft ? "Draft" : "Ready"}; ${p.mergeable}; head ${p.head_sha.slice(0, 7)}.`,
      `CI: ${p.checks}; fio checks on this head: ${o.check?.result ?? "not recorded"}.`,
      `GitHub review: ${p.review.replaceAll("_", " ")} (aggregate); fio review on this head: ${o.review ? `${o.review.verdict} by ${o.review.harness}` : "not recorded"}.`,
      `Linked issues: ${(p.linked_issues ?? c.repo.issues.filter((i) => i.linked_prs.includes(p.number)).map((i) => i.number)).map((n) => `${c.repo.owner}/${c.repo.name}#${n}`).join(", ") || "none recorded"}.`,
    );
    for (const review of o.reviews ?? [])
      facts.push(
        `Current-head review: ${review.verdict} by ${review.harness} at ${new Date(review.at).toISOString()}.`,
      );
    const checksPass =
      p.checks === "success" || (p.checks === "none" && o.check?.result === "pass");
    if (p.mergeable === "conflicting")
      recommendation = {
        text: "Resolve conflicts before merging.",
        choice: c.action === "resolve_conflicts" ? "approve" : null,
      };
    else if (p.checks === "failure" || o.check?.result === "fail")
      recommendation = {
        text: "Fix failing checks before merging.",
        choice: c.action === "fix_checks" ? "approve" : null,
      };
    else if (o.review?.verdict === "changes" || p.review === "changes_requested")
      recommendation = {
        text: "Address the requested changes before merging.",
        choice: c.action === "address_review" ? "approve" : null,
      };
    else if (
      c.action === "merge_pr" &&
      checksPass &&
      o.review?.verdict === "approve" &&
      p.mergeable === "mergeable" &&
      !p.draft &&
      !c.release?.pending.length
    )
      recommendation = {
        text: `Checks pass and ${o.review.harness} approved this head; merge.`,
        choice: "approve",
      };
    if (c.action === "merge_pr") guidance.approve = mergeEffect(c.repo);
  } else {
    facts.push(
      `Linked PRs: ${o.issue?.linked_prs.map((n) => `${c.repo.owner}/${c.repo.name}#${n}`).join(", ") || "none recorded"}.`,
    );
  }
  if (c.release?.pending.length)
    recommendation = {
      text: "Merge the approved PRs first, then regenerate the release.",
      choice: null,
    };
  const jobs = o.jobs.filter(
    (j) =>
      Number(j.input.number) === c.number ||
      (Array.isArray(j.input.items) &&
        j.input.items.some((i: { number?: number }) => i.number === c.number)),
  );
  facts.push(
    jobs.length
      ? `Recent work: ${jobs
          .slice(0, 3)
          .map(
            (j) =>
              `${j.id.slice(0, 8)} ${j.harness ?? j.kind} ${String(j.input.action ?? "lane work")} ${j.status}${j.error ? `: ${j.error.split("\n")[0]?.slice(0, 180)}` : ""}`,
          )
          .join("; ")}.`
      : "No previous job found in the 50 most recent jobs for this repo.",
  );
  if (!["merge_pr", "ready_pr", "check_pr"].includes(c.action)) {
    const task = proposalTask(c.action);
    guidance.approve = o.resident
      ? `Approve queues a job to ${task} in this repo's resident lane.`
      : c.harness
        ? `Approve queues ${c.harness} to ${task}, with an available harness as fallback.`
        : `Approve queues a job to ${task}; the harness is selected on approval.`;
  }
  return {
    ...guidance,
    observed_at: o.now,
    sha: c.sha,
    summary: `${kind} by ${item.author || "unknown"} (${role}) · ${size}${o.pull ? ` · ${o.pull.draft ? "draft" : "ready"}, ${o.pull.mergeable} · CI ${o.pull.checks}${o.check ? `, fio ${o.check.result}` : ""}${o.review ? ` · ${o.review.harness}: ${o.review.verdict}` : ""}` : ""}`,
    facts,
    recommendation,
    related: [],
  };
}

function itemKind(item: IssueSummary | PullSummary, pull?: PullSummary): string {
  if (pull?.kind === "release" || pull?.release) return "Release";
  if (
    /^(build|chore)\(deps[^)]*\):|^bump\b/i.test(item.title) ||
    item.labels.includes("dependencies")
  )
    return "Dependency bump";
  if (/^fix\b/i.test(item.title) || item.labels.includes("bug")) return "Fix";
  if (/^feat\b/i.test(item.title) || item.labels.includes("enhancement")) return "Feature";
  return pull ? "Pull request" : "Issue";
}

function mergeEffect(repo: RepoStatus): string {
  const method = MERGE_METHODS.find((m) => repo.merge_methods?.includes(m));
  if (!repo.merge_methods) return proposalGuidance("merge_pr", "", "").approve;
  if (!method) return "Approve attempts a merge, but no merge method is allowed in this snapshot.";
  const name = {
    squash: "a squash merge",
    merge: "a merge commit (squash is off on this repo)",
    rebase: "a rebase merge (squash and merge commits are off on this repo)",
  }[method];
  return `Approve merges now with ${name}, then deletes its branch.`;
}

function age(created: string, now: number): string {
  const hours = Math.floor((now - Date.parse(created)) / 3600_000);
  if (!Number.isFinite(hours) || hours < 0) return "age unknown";
  if (hours < 1) return "less than an hour old";
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} old`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} old`;
}
