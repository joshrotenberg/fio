import type { Job } from "../../shared/jobs.ts";
import { releaseText } from "../../shared/releases.ts";
import type { ItemContext, PullSummary, RepoStatus } from "../../shared/schema.ts";
import type { ActionView, WatchView } from "./api.ts";

export const DISCUSS_PROMPT = "Tell me what you see about this item and what our options are.";

/** Keep snapshots small enough for a chat request, with identity and links before long text. */
function snapshot(title: string, lines: string[]): ItemContext {
  const text = lines.filter(Boolean).join("\n\n");
  return {
    title: title.trim().slice(0, 300) || "Dashboard item",
    text: text.length > 12000 ? `${text.slice(0, 11997)}...` : text,
  };
}

export function jobContext(
  job: Job,
  item?: { id: string; kind?: string; text: string; options?: string[] },
): ItemContext {
  const number = job.input.number;
  const title = String(job.input.title ?? job.input.command ?? job.input.prompt ?? "");
  return snapshot(
    item?.text ??
      `${job.kind}: ${job.project}${number ? `#${number}` : ""}${title ? `: ${title}` : ""}`,
    [
      `Repo: ${job.project}\nKind: ${job.kind}\nJob: ${job.id}\nStatus: ${job.status}`,
      `${number ? `Number: ${number}\n` : ""}${title ? `Title: ${title.slice(0, 500)}` : ""}`,
      typeof job.input.url === "string" ? `<${job.input.url}>` : "",
      job.project.includes("/")
        ? `<https://github.com/${job.project}${number ? `/issues/${number}` : ""}>`
        : "",
      item
        ? `Attention ${item.id} (${item.kind ?? "discuss"}): ${item.text}\nOptions: ${(item.options ?? []).join(", ")}`
        : "",
      job.error ? `Error: ${job.error.slice(0, 4000)}` : "",
      job.result
        ? `Report:\n${[
            `Done: ${job.result.done}`,
            `Next: ${job.result.next}`,
            `Blockers: ${job.result.blockers}`,
            `Decisions: ${job.result.decisions}`,
            `Snippet: ${job.result.snippet}`,
            `Attention: ${JSON.stringify(job.result.attention)}`,
            `Artifacts: ${JSON.stringify(job.result.artifacts)}`,
          ]
            .join("\n")
            .slice(0, 6000)}`
        : "",
      `Input: ${JSON.stringify(job.input).slice(0, 3000)}`,
    ],
  );
}

export function actionContext(action: ActionView): ItemContext {
  const repo = String(action.input.repo ?? "fio");
  const number = action.input.number;
  return snapshot(action.summary, [
    `Repo: ${repo}\nKind: ${action.kind}\nAction: ${action.id}\nStatus: ${action.status}`,
    number ? `Number: ${number}` : "",
    typeof action.input.url === "string" ? `<${action.input.url}>` : "",
    typeof action.result?.url === "string" ? `<${action.result.url}>` : "",
    repo.includes("/") ? `<https://github.com/${repo}${number ? `/issues/${number}` : ""}>` : "",
    `Summary: ${action.summary}`,
    action.error ? `Error: ${action.error}` : "",
    `Input: ${JSON.stringify(action.input).slice(0, 6000)}`,
    action.result ? `Result: ${JSON.stringify(action.result)}` : "",
  ]);
}

export function proposalContext(work: WatchView["work"][number]): ItemContext {
  return snapshot(`${work.repo}#${work.number}: ${work.title}`, [
    `Repo: ${work.repo}\nKind: ${work.action}\nProposal: ${work.id}\nStatus: ${work.status}`,
    `<${work.url}>`,
    `Title: ${work.title}\nReason: ${work.context?.waiting ?? work.reason}`,
    work.context ? JSON.stringify(work.context) : "",
    work.release ? releaseText(work.release) : "",
    work.release_check ?? "",
  ]);
}

export function pullContext(repo: string, pull: PullSummary, step?: string): ItemContext {
  return snapshot(`${repo}#${pull.number}: ${pull.title}`, [
    `Repo: ${repo}\nKind: pull request\nNumber: ${pull.number}\nTitle: ${pull.title}`,
    `<${pull.url}>`,
    step ? `Lifecycle: ${step}` : "",
    `Checks: ${pull.checks}\nReview: ${pull.review}\nMergeable: ${pull.mergeable}\nDraft: ${pull.draft}\nBranch: ${pull.branch}`,
    pull.release ? `Kind: release\n${releaseText(pull.release)}` : "",
    pull.body,
  ]);
}

export function repoContext(repo: RepoStatus): ItemContext {
  return snapshot(`${repo.owner}/${repo.name}`, [
    `Repo: ${repo.owner}/${repo.name}\nKind: repository`,
    `<${repo.url}>`,
    `Default branch: ${repo.default_branch}\nLast push: ${repo.pushed_at}\nOpen issues: ${repo.open_issues}`,
    ...repo.pulls.map((p) => `PR #${p.number}: ${p.title}\n<${p.url}>\nChecks: ${p.checks}`),
    ...repo.issues.map((i) => `Issue #${i.number}: ${i.title}\n<${i.url}>`),
  ]);
}
