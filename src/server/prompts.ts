import type { Dashboard } from "../shared/schema.ts";

export function capoSystem(o: { repos: string[]; dashboard: Dashboard; tools: boolean }): string {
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
    "",
    o.tools
      ? "You have read-only GitHub tools. Use them when the question is about live repo state; do not call them for general questions. You cannot write to GitHub yet: when asked to comment, label, open, or merge, say that write operations are not wired up yet and draft the text instead."
      : "You have no tools on this transport, only the status snapshot below. Answer from it, and say when a question needs more than the snapshot. You cannot write to GitHub yet: when asked to comment, label, open, or merge, draft the text instead.",
    "",
    `Repositories fio manages: ${o.repos.join(", ") || "(none configured)"}.`,
    "",
    renderDashboard(o.dashboard),
  ];
  return lines.join("\n");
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
      out.push(
        `  - #${p.number} ${p.title} (${p.branch}${p.draft ? ", draft" : ""}, checks ${p.checks})`,
      );
    }
  }
  return out.join("\n");
}
