import { RepoSettings } from "../../shared/settings.ts";
import {
  type ActionKind,
  type ActionStore,
  CancelJob,
  CloseIssue,
  Comment,
  FileIssue,
  MergePull,
  OpenPull,
  RepoRef,
  RetryJob,
  SetLabels,
  SetRepoSetting,
} from "../actions.ts";
import type { GitHub } from "../github.ts";
import type { JobStore } from "../jobs.ts";
import { classify, type PullRow } from "../mergeable.ts";
import type { RepoList } from "../repos.ts";
import type { RepoSettingsStore } from "../settings.ts";
import { settingChoices } from "./settings.ts";

import { type Tool, tool } from "./shared.ts";

/**
 * Write tools. Each one records a proposal and tells the model so; the person confirms in the
 * chat and only then does anything reach GitHub, change the repo list, or change the queue's
 * history. `gh`, `repos`, and `jobs` are read only here, to pin what a proposal is about. `onProposal` lets the chat stream show the
 * card.
 */
export function writeTools(
  actions: ActionStore,
  gh: GitHub,
  repos: RepoList,
  jobs: JobStore,
  onProposal: (id: string) => void,
  settings?: RepoSettingsStore,
): Tool[] {
  const AWAIT =
    "Nothing happens until the person confirms the card in the chat. Say in your text what you proposed and why.";
  const propose = (kind: ActionKind, input: Record<string, unknown>, summary: string) => {
    const a = actions.propose(kind, input, summary);
    onProposal(a.id);
    return { proposed: a.id, status: "awaiting confirmation" };
  };
  return [
    tool(
      "propose_issue",
      `Propose filing a GitHub issue. ${AWAIT} Use conventional-commit title prefixes (feat:, fix:, chore:, docs:) and the repo's labels (p1/p2/p3, area/*, size/*).`,
      FileIssue,
      async (input) => propose("file_issue", input, `File issue on ${input.repo}: ${input.title}`),
    ),
    tool(
      "comment_on_issue",
      `Propose a comment on an issue or pull request. ${AWAIT}`,
      Comment,
      async (input) =>
        propose("comment_on_issue", input, `Comment on ${input.repo}#${input.number}`),
    ),
    tool(
      "set_labels",
      `Propose adding and removing labels on an issue or pull request. ${AWAIT}`,
      SetLabels,
      async (input) => {
        const parts = [...input.add.map((l) => `+${l}`), ...input.remove.map((l) => `-${l}`)].join(
          " ",
        );
        return propose("set_labels", input, `Labels on ${input.repo}#${input.number}: ${parts}`);
      },
    ),
    tool(
      "close_issue",
      `Propose closing an issue, with an optional comment posted first. ${AWAIT}`,
      CloseIssue,
      async (input) =>
        propose(
          "close_issue",
          input,
          `Close ${input.repo}#${input.number} as ${input.reason.replace("_", " ")}`,
        ),
    ),
    tool(
      "create_pull_request",
      `Propose opening a pull request from an existing branch, a draft by default. ${AWAIT} Use a conventional-commit title and reference the issue in the body (Closes owner/name#N).`,
      OpenPull,
      async (input) => {
        // Pin the target now so the card shows where confirming will land.
        const base =
          input.base ||
          (await gh.rest<{ default_branch: string }>(`/repos/${input.repo}`)).default_branch;
        return propose(
          "create_pull_request",
          { ...input, base },
          `Open ${input.draft ? "draft" : "ready"} PR on ${input.repo}, ${input.head} into ${base}: ${input.title}`,
        );
      },
    ),
    tool(
      "merge_pull_request",
      `Propose merging a pull request (squash by default; a method the repo does not allow falls back to one it does) and deleting its branch. The proposal pins the current head; if the branch moves before confirmation, GitHub refuses the merge. ${AWAIT}`,
      MergePull.pick({ repo: true, number: true, method: true }),
      async (input) => {
        const pr = await gh.rest<
          PullRow & {
            title: string;
            head: { sha: string; ref: string; repo: { full_name: string } | null };
          }
        >(`/repos/${input.repo}/pulls/${input.number}`);
        if (pr.merged || pr.state !== "open")
          throw new Error(`${input.repo}#${input.number} is ${pr.merged ? "merged" : pr.state}`);
        // A merge GitHub would refuse is not proposed: conflicts go to a fix first, and an
        // uncomputed state is read again in a moment.
        const gate = classify(pr);
        if (gate.kind !== "ok")
          throw new Error(
            `${input.repo}#${input.number} is not mergeable now: ${gate.reason}${gate.kind === "wait" ? "; ask again shortly" : ""}`,
          );
        // Only a branch in the same repo is deleted after the merge; a fork's is not ours.
        const branch = pr.head.repo?.full_name === input.repo ? pr.head.ref : "";
        return propose(
          "merge_pull_request",
          { ...input, sha: pr.head.sha, branch },
          `Merge ${input.repo}#${input.number} (${input.method}): ${pr.title}`,
        );
      },
    ),
    tool(
      "add_repo",
      `Propose adding a repo to the list fio manages: the dashboard, the watch loop, and the workers' clones. ${AWAIT}`,
      RepoRef,
      async ({ repo }) => {
        // GitHub's spelling of the name, and a repo that does not exist is never proposed.
        const r = await gh.rest<{ full_name: string; archived?: boolean }>(`/repos/${repo}`);
        if (repos.has(r.full_name)) throw new Error(`${r.full_name} is already in the list`);
        return propose(
          "add_repo",
          { repo: r.full_name },
          `Add ${r.full_name} to the repos fio manages${r.archived ? " (archived)" : ""}`,
        );
      },
    ),
    tool(
      "remove_repo",
      `Propose removing a repo from the list fio manages. Nothing on GitHub changes. ${AWAIT}`,
      RepoRef,
      async ({ repo }) => {
        const name = repos.list().find((r) => r.toLowerCase() === repo.toLowerCase());
        if (!name) throw new Error(`${repo} is not in the list: ${repos.list().join(", ")}`);
        return propose("remove_repo", { repo: name }, `Remove ${name} from the repos fio manages`);
      },
    ),
    ...(settings
      ? [
          tool(
            "set_repo_setting",
            `Propose changing one of a repo's rules (see get_repo_settings for the keys and choices), or resetting it to the default with null. The next watch tick applies it. ${AWAIT}`,
            SetRepoSetting.pick({ repo: true, key: true, value: true }),
            async (input) => {
              const name = repos.list().find((r) => r.toLowerCase() === input.repo.toLowerCase());
              if (!name)
                throw new Error(`${input.repo} is not in the list: ${repos.list().join(", ")}`);
              if (input.value !== null) {
                const ok = RepoSettings.shape[input.key].safeParse(input.value);
                if (!ok.success)
                  throw new Error(`invalid ${input.key}: ${settingChoices(input.key)}`);
              }
              const r = await gh.rest<{ private?: boolean }>(`/repos/${name}`);
              const isPrivate = r.private === true;
              const before = settings.resolved(name, isPrivate)[input.key];
              return propose(
                "set_repo_setting",
                { repo: name, key: input.key, value: input.value, private: isPrivate },
                `Set ${name} ${input.key} from ${before} to ${input.value ?? "the default"}`,
              );
            },
          ),
        ]
      : []),
    tool(
      "cancel_job",
      `Propose stopping a queued or running job, by id or a unique prefix. ${AWAIT}`,
      CancelJob,
      async ({ id }) => {
        const j = jobs.find(id);
        if (!j) throw new Error(`no job ${id}`);
        if (j.status !== "queued" && j.status !== "running")
          throw new Error(`job ${j.id} is ${j.status}`);
        return propose(
          "cancel_job",
          { id: j.id },
          `Cancel ${j.status} job ${j.id.slice(0, 8)}: ${j.kind} on ${j.project}`,
        );
      },
    ),
    tool(
      "retry_job",
      `Propose queuing a failed or cancelled job again as a new job, optionally on the other harness (claude-code, codex) or with another profile (tier, effort, model). ${AWAIT}`,
      RetryJob,
      async (input) => {
        const j = jobs.find(input.id);
        if (!j) throw new Error(`no job ${input.id}`);
        if (j.status !== "failed" && j.status !== "cancelled")
          throw new Error(`job ${j.id} is ${j.status}; only failed or cancelled jobs are retried`);
        if (input.harness && j.kind !== "claude-code" && j.kind !== "codex")
          throw new Error(`a ${j.kind} job has no harness to change`);
        const changes = [
          input.harness && `on ${input.harness}`,
          input.profile && `with ${JSON.stringify(input.profile)}`,
        ].filter(Boolean);
        return propose(
          "retry_job",
          { ...input, id: j.id },
          `Retry ${j.status} job ${j.id.slice(0, 8)}: ${j.kind} on ${j.project}${changes.length ? ` ${changes.join(" ")}` : ""}`,
        );
      },
    ),
  ];
}
