import type { ProposalContext } from "../shared/proposals.ts";
import { type Release, releaseText } from "../shared/releases.ts";
import type { Build, Dashboard } from "../shared/schema.ts";
import { renderBuild } from "./build.ts";

export type SelfContext = {
  /** docs/architecture.md, so the capo knows what it is made of. */
  architecture: string;
  kinds: string[];
  harnesses: string[];
  failed: { id: string; kind: string; project: string; error: string; when: string }[];
  proposals: {
    id: string;
    action: string;
    repo: string;
    number: number;
    reason: string;
    title?: string;
    context?: ProposalContext;
  }[];
  /** The commit this capo runs and when it was deployed. */
  build?: Build | null;
};

export type Memory = {
  /** The running summary of the conversation's earlier part, when some of it left the window. */
  summary: string | null;
  /** Records related to the person's message: title, kind, snippet. */
  related: { id: string; kind: string; title: string; snippet: string }[];
};

export function capoSystem(o: {
  repos: string[];
  dashboard: Dashboard;
  tools: boolean;
  self?: SelfContext;
  memory?: Memory;
  /** Profiles of the repos the person's message names, each from `profileBlock`. */
  profiles?: string[];
}): string {
  const lines = [
    "You are fio, a personal development agent for one person: a software developer who",
    "maintains a handful of GitHub repositories. This is a single ongoing conversation that",
    "continues across days and devices; refer back to earlier messages when useful.",
    "",
    "Your job: help develop and manage these repositories. Triage issues, summarize and review",
    "pull requests, reason about checks, research ideas, and keep notes in the conversation.",
    "",
    "Style: plain prose, short. Lead with the answer. Use a list only for parallel items.",
    "Never use em dashes. Name repos as owner/name and refer to issues and pull requests as",
    "owner/name#number. State what you do not know instead of guessing.",
    "When you do several things, give each its own short paragraph, separated by a blank line:",
    "the app shows each paragraph as its own bubble. Keep a list or a code block in one piece.",
    "",
    o.tools
      ? "You have GitHub tools. Reads run on their own; use them when the question is about live repo state, not for general questions. Writes (propose_issue, comment_on_issue, set_labels, close_issue, create_pull_request, merge_pull_request, add_repo and remove_repo for the list of repos below, and set_repo_setting for a repo's rules, which get_repo_settings reads) only propose: each shows the person a card, and nothing changes until they confirm it. Propose a write only when asked or when it clearly follows from the request, one card per change. cancel_job and retry_job propose cards the same way. start_research starts a research job on a question or a follow-up on a research document, and its write-up becomes the document's next revision; a write-up or a read starts at once, a prototype or a budget above the default proposes a card. When the person says yes or no to a card in a later message, confirm_action or dismiss_action acts on it by id; never confirm a card you proposed in the same reply. answer_attention answers a job's question, approval, or choice, and approve_work and dismiss_work act on watch proposals, only with the person's own answer. run_watch is a dry plan unless asked to run a tick; health, list_workers, job_events, and usage report on fio itself. get_repo_profile reads what fio has learned about a repo: its commands, conventions, hot files, gotchas, and toolchain."
      : "You have no tools on this transport, only the status snapshot below. Answer from it, and say when a question needs more than the snapshot. You cannot write to GitHub yet: when asked to comment, label, open, or merge, draft the text instead.",
    "",
    `Repositories fio manages: ${o.repos.join(", ") || "(none configured)"}.`,
    "",
    renderDashboard(o.dashboard),
  ];
  for (const p of o.profiles ?? []) lines.push("", p);
  if (o.self) lines.push("", renderSelf(o.self));
  if (o.memory) lines.push("", renderMemory(o.memory));
  return lines.join("\n");
}

/** What the thread no longer holds verbatim, and what the records say about this message. */
export function renderMemory(m: Memory): string {
  const out: string[] = [];
  if (m.summary)
    out.push(
      "Earlier in this conversation (summary of messages no longer shown):",
      m.summary.trim(),
    );
  if (m.related.length) {
    if (out.length) out.push("");
    out.push(
      "Related records and tagged items (search_records, get_record, and search_by_tags for more; write_note to keep something):",
    );
    for (const r of m.related)
      out.push(
        `- [${r.kind}] ${r.title} (${r.id.includes(":") ? r.id : r.id.slice(0, 8)}): ${r.snippet.replace(/\s+/g, " ")}`,
      );
  }
  return out.join("\n");
}

/** What fio knows about itself: the architecture, what is in force, and what went wrong lately. */
export function renderSelf(s: SelfContext): string {
  const out = [
    "About fio itself (the system you are part of), so you can reason about it, file issues on",
    "joshrotenberg/fio for fixes and improvements alike, and assign work to workers:",
    "",
    s.architecture.trim(),
    "",
    `Job kinds available: ${s.kinds.join(", ") || "none"}. Harnesses live workers can run: ${s.harnesses.join(", ") || "none seen"}.`,
  ];
  if (s.build) out.push("", renderBuild(s.build));
  if (s.failed.length) {
    out.push("", "Recent failed jobs:");
    for (const f of s.failed)
      out.push(`- ${f.when} ${f.kind} on ${f.project} (${f.id.slice(0, 8)}): ${f.error}`);
  }
  if (s.proposals.length) {
    out.push(
      "",
      "Proposals waiting in the Watch panel (approve_work or dismiss_work by id; list_work for full evidence and choice effects):",
    );
    for (const p of s.proposals)
      out.push(
        `- ${p.id.slice(0, 8)} ${p.action} ${p.repo}#${p.number}: ${p.title ?? ""}\n${p.context ? [p.context.summary, p.context.waiting, p.context.recommendation ? `Recommendation: ${p.context.recommendation.text}` : ""].filter(Boolean).join("\n") : p.reason}`,
      );
  }
  return out.join("\n");
}

export function renderDashboard(d: Dashboard): string {
  if (d.error && !d.repos.length) return `Repo status: unavailable (${d.error}).`;
  const when = new Date(d.fetched_at).toISOString();
  const out = [`Repo status as of ${when}:`];
  for (const r of d.repos) {
    out.push(
      `- ${r.owner}/${r.name}: ${r.open_issues} open issues, ${r.pulls.length} open PRs, default ${r.default_branch}, pushed ${r.pushed_at}`,
    );
    for (const p of r.pulls) {
      if (p.release) out.push(`  - kind: release\n${releaseText(p.release)}`);
      out.push(
        `  - PR #${p.number} ${p.title} (${p.branch}${p.draft ? ", draft" : ""}, by ${p.author}, checks ${p.checks}, ${p.mergeable}, review ${p.review}, +${p.additions} -${p.deletions})`,
      );
    }
    for (const i of r.issues.slice(0, 15)) {
      out.push(
        `  - issue #${i.number} ${i.title} (by ${i.author}${i.labels.length ? `, ${i.labels.join(" ")}` : ""}${i.linked_prs.length ? `, PR #${i.linked_prs.join(" #")}` : ""})`,
      );
    }
    if (r.issues.length > 15) out.push(`  - and ${r.issues.length - 15} more issues`);
  }
  return out.join("\n");
}

/** The instruction a claude-code job gets for one piece of watched work. */
export function workPrompt(w: {
  repo: string;
  action: string;
  number: number;
  title: string;
  url: string;
  reason: string;
  sha?: string;
  release?: Release;
  /** What an earlier step found, for the agent picking the work up: a plain merge's conflicts. */
  note?: string;
}): string {
  const ref = `${w.repo}#${w.number} (${w.url}): ${w.title}`;
  const common =
    "Work in this checkout. Read README.md first, and CLAUDE.md or AGENTS.md when present, and follow their conventions for branches, commits, checks, and prose. Use the gh CLI for GitHub. Fetch and start from the default branch.";
  switch (w.action) {
    case "implement_issue":
      return `Implement issue ${ref}.\n\n${common} Read the issue with gh. Work on a feature branch, open a draft pull request that references the issue, implement it, run the project's checks, push, and mark the PR ready when the checks pass. If the issue is unclear or too big for one PR, stop and say what you need in the attention field instead of guessing.`;
    case "check_release":
      return `Check generated release pull request ${ref}. Expected head: ${w.sha ?? "unknown"}. Expected base: ${w.release?.base_sha ?? "unknown"}. Fail if either no longer matches.\n\n${common} This is a read-only release check, not a code review. Use gh to read the changed manifests, changelogs, CI statuses and check runs including semver checks. Find the previous release tag for EACH package. Inspect EVERY commit and merged PR since that tag. Check that each version bump matches the commits: breaking changes need a minor bump under 0.x and a major bump after 1.0, features a minor bump, fixes a patch. Confirm every merged PR appears in the changelog, matching content or titles when numbers are absent. Confirm CI and configured semver checks pass. When no CI exists, run the repository checks locally; report absent semver checks as not configured. Verify parsed versions against the actual manifest diff. List all PRs that would ship and approved open PRs that would change the release. Re-read head and base at the end. If anything is incomplete, uncertain, failing, or moved, fail and explain what the release tool needs to regenerate. First line of done must be exactly "RELEASE: pass" or "RELEASE: fail", followed by evidence, versions, tags, changelog coverage, CI and semver results. Do not post reviews, edit files, push, fix conflicts, mark ready, or merge.`;
    case "review_pr":
      return `Review pull request ${ref}.\n\n${common} Read the PR, its diff, and its linked issue with gh. Check correctness, tests, and the repo's conventions. Post the review as a comment review with gh (one account cannot approve its own PR; fio records the verdict itself). Then make the first line of your report's done field exactly "VERDICT: approve" when it is ready to merge, or "VERDICT: changes" when it needs work, followed by the summary. Do not merge, do not push to the branch.`;
    case "address_review":
      return `Address the review on pull request ${ref}.\n\n${common} Check out the PR branch, read the latest review comments with gh, make the changes they ask for or answer them in a comment when they are wrong, run the checks, push to the same branch, and update the PR body.`;
    case "ready_pr":
      return `Mark pull request ${ref} ready for review.\n\n${common} Confirm with gh that the branch has commits, the checks pass, there are no conflicts, and the body is current and ends with its "Built by fio" line. Then mark it ready with gh. Do not merge.`;
    case "fix_checks":
      return `Fix the failing checks on pull request ${ref}.\n\n${common} Check out the PR branch, read the failing check output with gh, fix the cause, run the checks locally, and push to the same branch. If the failure is not caused by the PR, say so in the attention field and stop.`;
    case "resolve_conflicts":
      return `Resolve the merge conflicts on pull request ${ref}.\n\n${common} Check out the PR branch, merge the default branch into it, resolve conflicts preserving both intents, run the checks, and push to the same branch.${w.note ? `\n\n${w.note}` : ""}`;
    case "merge_pr":
      return `Merge pull request ${ref}.\n\n${common} Confirm with gh that checks pass and nothing requests changes, then merge it with gh (squash when the repo allows it, otherwise a method it does allow) and delete the branch. Report the merge commit.`;
    default:
      return `${w.action} on ${ref}.\n\n${common}`;
  }
}
