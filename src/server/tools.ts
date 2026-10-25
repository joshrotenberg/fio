import { z } from "zod";
import { JobInput, Profile } from "../shared/jobs.ts";
import { ResearchName, ResearchStatus } from "../shared/research.ts";
import {
  type ActionKind,
  type ActionStore,
  CloseIssue,
  Comment,
  FileIssue,
  MergePull,
  OpenPull,
  RepoRef,
  SetLabels,
} from "./actions.ts";
import type { DashboardCache, GitHub } from "./github.ts";
import { chooseHarness, HARNESSES, type Harness, monthStart } from "./harness.ts";
import type { JobStore } from "./jobs.ts";
import { classify, type PullRow } from "./mergeable.ts";
import { PROFILES } from "./profiles.ts";
import type { ToolSpec } from "./providers/types.ts";
import { RECORD_KINDS, type RecordStore } from "./records.ts";
import type { RepoList } from "./repos.ts";
import type { ResearchStore } from "./research.ts";
import type { Watch } from "./watch.ts";

/** A tool the capo can call: a provider-neutral spec plus the function behind it. */
export type Tool = {
  spec: ToolSpec;
  run: (input: unknown) => Promise<string>;
};

const RESULT_LIMIT = 24_000;

/** Bound a tool result before it reaches the model or the stored conversation. */
export function limitResult(content: string): string {
  return content.length > RESULT_LIMIT ? `${content.slice(0, RESULT_LIMIT)}\n(truncated)` : content;
}

export function tool<I>(
  name: string,
  description: string,
  schema: z.ZodType<I>,
  run: (input: I) => Promise<unknown>,
): Tool {
  return {
    spec: { name, description, input_schema: z.toJSONSchema(schema) },
    run: async (raw) => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error(`invalid input: ${parsed.error.message}`);
      const out = await run(parsed.data);
      return typeof out === "string" ? out : JSON.stringify(out, null, 1);
    },
  };
}

const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name");

type IssueRow = {
  number: number;
  title: string;
  state: string;
  labels: { name: string }[];
  user: { login: string } | null;
  updated_at: string;
  pull_request?: unknown;
  body?: string | null;
  comments?: number;
  html_url: string;
};

/** Read-only GitHub tools. Writes are in `writeTools`, each behind a confirmation in the chat. */
export function githubTools(gh: GitHub, dashboard: DashboardCache): Tool[] {
  return [
    tool(
      "repo_dashboard",
      "Status of every repo fio manages: open pull requests with check state, open issue counts, last push.",
      z.object({
        refresh: z.boolean().optional().describe("Fetch fresh data instead of the cache."),
      }),
      ({ refresh }) => dashboard.get(refresh ?? false),
    ),
    tool(
      "list_issues",
      "Open issues in a repo (not pull requests), newest updated first.",
      z.object({
        repo: Repo,
        labels: z.string().optional().describe("Comma-separated label names to filter by."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ repo, labels, limit }) => {
        const rows = await gh.rest<IssueRow[]>(`/repos/${repo}/issues`, {
          state: "open",
          per_page: limit,
          sort: "updated",
          ...(labels ? { labels } : {}),
        });
        return rows
          .filter((r) => !r.pull_request)
          .map((r) => ({
            number: r.number,
            title: r.title,
            labels: r.labels.map((l) => l.name),
            author: r.user?.login ?? "",
            updated_at: r.updated_at,
          }));
      },
    ),
    tool(
      "get_issue",
      "One issue with its body and labels.",
      z.object({ repo: Repo, number: z.number().int().positive() }),
      async ({ repo, number }) => {
        const r = await gh.rest<IssueRow>(`/repos/${repo}/issues/${number}`);
        return {
          number: r.number,
          title: r.title,
          state: r.state,
          labels: r.labels.map((l) => l.name),
          author: r.user?.login ?? "",
          comments: r.comments ?? 0,
          url: r.html_url,
          body: r.body ?? "",
        };
      },
    ),
    tool(
      "get_pull",
      "One pull request: title, body, branches, draft state, review decision, change size.",
      z.object({ repo: Repo, number: z.number().int().positive() }),
      async ({ repo, number }) => {
        const r = await gh.rest<{
          number: number;
          title: string;
          body: string | null;
          state: string;
          draft: boolean;
          merged: boolean;
          mergeable_state: string;
          head: { ref: string };
          base: { ref: string };
          user: { login: string } | null;
          additions: number;
          deletions: number;
          changed_files: number;
          html_url: string;
        }>(`/repos/${repo}/pulls/${number}`);
        return {
          number: r.number,
          title: r.title,
          state: r.merged ? "merged" : r.state,
          draft: r.draft,
          author: r.user?.login ?? "",
          head: r.head.ref,
          base: r.base.ref,
          mergeable_state: r.mergeable_state,
          additions: r.additions,
          deletions: r.deletions,
          changed_files: r.changed_files,
          url: r.html_url,
          body: r.body ?? "",
        };
      },
    ),
    tool(
      "list_pull_files",
      "Files changed by a pull request with additions and deletions per file.",
      z.object({ repo: Repo, number: z.number().int().positive() }),
      async ({ repo, number }) => {
        const rows = await gh.rest<
          { filename: string; status: string; additions: number; deletions: number }[]
        >(`/repos/${repo}/pulls/${number}/files`, { per_page: 100 });
        return rows.map((f) => ({
          file: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
        }));
      },
    ),
  ];
}

/** The broker's own tools: put work on the queue and read what workers did with it. */
export function jobTools(jobs: JobStore): Tool[] {
  return [
    tool(
      "list_workers",
      "Workers: identity, live state, current jobs and progress, capabilities, checkout usage, recent results and restarts. Missing observations are unknown.",
      z.object({}),
      async () => ({ workers: jobs.workerViews(), live: jobs.liveWorkers().map((w) => w.id) }),
    ),
    tool(
      "enqueue_job",
      `Put a job on the queue for a worker. Kinds: shell (input: {repo?, command}), agent (input: {repo, prompt}; picks claude-code or codex by round robin), claude-code or codex (the same, on that harness), subagent (input: {prompt, system?}). Needs name what the job must have where it runs: repos, credentials (gh, claude, codex), tools, isolation. profile sets the model tier (cheap, mid, strong) and effort (low, medium, high); the default per action is ${JSON.stringify(PROFILES)}.`,
      JobInput.extend({ profile: Profile.partial().optional() }),
      async ({ profile, ...input }) => {
        let kind = input.kind;
        if (kind === "agent") {
          const live = jobs.availableHarnesses() as Harness[];
          kind =
            chooseHarness(live.length ? live : [...HARNESSES], jobs.harnessUsage(monthStart())) ??
            "claude-code";
        }
        const j = jobs.enqueue({
          ...input,
          kind,
          harness: kind === "claude-code" || kind === "codex" ? kind : null,
        });
        return { id: j.id, status: j.status, kind: j.kind, project: j.project };
      },
    ),
    tool(
      "list_jobs",
      "Jobs on the queue and recent results: running first, then queued, then finished.",
      z.object({
        status: z.enum(["queued", "running", "done", "failed", "cancelled"]).optional(),
        project: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ status, project, limit }) =>
        jobs.list({ status, project, limit }).map((j) => ({
          id: j.id,
          kind: j.kind,
          project: j.project,
          status: j.status,
          worker: j.worker,
          created_at: new Date(j.created_at).toISOString(),
          done: j.result?.done ?? null,
          error: j.error,
        })),
    ),
    tool(
      "get_job",
      "One job with its report and the last events, by id or a unique id prefix.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const j = jobs.find(id);
        if (!j) throw new Error(`no job ${id}`);
        const events = jobs.eventsOf(j.id).slice(-30);
        return { ...j, events: events.map((e) => ({ type: e.type, text: e.text.slice(0, 500) })) };
      },
    ),
  ];
}

/**
 * Write tools. Each one records a proposal and tells the model so; the person confirms in the
 * chat and only then does anything reach GitHub or change the repo list. `gh` and `repos` are
 * read only here, to pin what a proposal is about. `onProposal` lets the chat stream show the
 * card.
 */
export function writeTools(
  actions: ActionStore,
  gh: GitHub,
  repos: RepoList,
  onProposal: (id: string) => void,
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
  ];
}

/** Acting on the watch loop's proposals from the chat, the same as the panel's buttons. */
export function watchTools(watch: Watch): Tool[] {
  return [
    tool(
      "list_work",
      "What the watch loop proposed, queued, or skipped lately, with reasons. Open proposals always come first and in full. error is why the last attempt did not land, with GitHub's status and message.",
      z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      async ({ limit }) =>
        [...watch.proposals(), ...watch.list(limit).filter((w) => w.status !== "proposed")].map(
          (w) => ({
            id: w.id,
            status: w.status,
            action: w.action,
            repo: w.repo,
            number: w.number,
            title: w.title,
            rule: w.rule,
            reason: w.reason,
            job_id: w.job_id,
            error: w.error,
          }),
        ),
    ),
    tool(
      "approve_work",
      "Approve a proposal from the watch loop by id (a prefix is enough): queues the job on the chosen harness.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const full = watch.findProposal(id);
        if (!full) throw new Error(`no open proposal matching ${id}`);
        const w = await watch.approve(full.id);
        return {
          id: w?.id,
          status: w?.status,
          job_id: w?.job_id,
          action: full.action,
          repo: full.repo,
          number: full.number,
          title: full.title,
        };
      },
    ),
    tool(
      "dismiss_work",
      "Dismiss a proposal from the watch loop by id (a prefix is enough); it stays dismissed for a week.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const full = watch.findProposal(id);
        if (!full) throw new Error(`no open proposal matching ${id}`);
        return {
          id: full.id,
          status: watch.dismiss(full.id)?.status,
          action: full.action,
          repo: full.repo,
          number: full.number,
          title: full.title,
        };
      },
    ),
  ];
}

/** fio's own memory: notes and research it writes, and everything it has indexed. */
export function recordTools(records: RecordStore, research: ResearchStore): Tool[] {
  return [
    tool(
      "write_note",
      "Keep a note or a piece of research: it is indexed for search, shown in the Records panel, and written as a Markdown file downloadable from Outputs. Use it for decisions, findings, and anything the person asks to remember. No confirmation needed. With kind research, the title is the question: a new name (from `name`, or derived from the title) creates a research document, and an existing name adds a revision that replaces its current text. Write research as Markdown with the sections Answer, Evidence, Recommendation, Open questions, Sources, in that order, leaving out any with nothing to say.",
      z.object({
        title: z.string().trim().min(1).max(120),
        text: z.string().trim().min(1),
        kind: z.enum(["note", "research"]).default("note"),
        name: ResearchName.optional().describe(
          "Research only: the document's name, to add a revision to it or to choose the name of a new one.",
        ),
        project: z.string().default(""),
        tags: z.array(z.string()).default([]),
      }),
      async ({ title, text, kind, name, project, tags }) => {
        if (kind === "research") {
          const { document, revision } = research.write({
            name,
            question: title,
            project,
            text,
            prompt: title,
            tags,
          });
          return {
            name: document.name,
            revision,
            status: document.status,
            record_id: document.record_id,
            file: research.filePath(document.name),
          };
        }
        const r = records.add({ kind, title, text, project, tags });
        return { id: r.id, title: r.title, file: records.filePath(r) };
      },
    ),
    tool(
      "search_records",
      "Full-text search over notes, research, job reports, conversation messages, and summaries. Returns snippets; get_record for the full text.",
      z.object({
        query: z.string().min(1),
        kind: z.enum(RECORD_KINDS).optional(),
        project: z.string().optional(),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      async ({ query, kind, project, limit }) =>
        records.search(query, { kind, project, limit }).map((h) => ({
          id: h.id,
          kind: h.kind,
          title: h.title,
          project: h.project,
          snippet: h.snippet,
          updated_at: new Date(h.updated_at).toISOString(),
        })),
    ),
    tool(
      "get_record",
      "One record in full, by id or id prefix.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const r = records.get(id);
        if (!r) throw new Error(`no record ${id}`);
        return r;
      },
    ),
    tool(
      "list_notes",
      "Recent notes and research, newest first.",
      z.object({
        project: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ project, limit }) =>
        [
          ...records.list({ kind: "note", project, limit }),
          ...records.list({ kind: "research", project, limit }),
        ]
          .sort((a, b) => b.updated_at - a.updated_at)
          .slice(0, limit)
          .map((r) => ({
            id: r.id,
            kind: r.kind,
            title: r.title,
            project: r.project,
            tags: r.tags,
            updated_at: new Date(r.updated_at).toISOString(),
          })),
    ),
  ];
}

/** Research documents: one per question, with a status, links, and revisions. */
export function researchTools(research: ResearchStore): Tool[] {
  const brief = (d: ReturnType<ResearchStore["list"]>[number]) => ({
    name: d.name,
    question: d.question,
    project: d.project,
    status: d.status,
    ...(d.superseded_by ? { superseded_by: d.superseded_by } : {}),
    links: d.links,
    revisions: d.revisions,
    updated_at: new Date(d.updated_at).toISOString(),
  });
  return [
    tool(
      "list_research",
      "Research documents, open questions first, then the most recently answered. Filter by status or project, or search the question and current text.",
      z.object({
        status: ResearchStatus.optional(),
        project: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ status, project, query, limit }) =>
        research.list({ status, project, q: query, limit }).map(brief),
    ),
    tool(
      "get_research",
      "One research document by name: its question, status, links, the current revision's text, and the list of revisions. Pass `revision` to read an earlier one.",
      z.object({ name: z.string(), revision: z.number().int().positive().optional() }),
      async ({ name, revision }) => {
        const d = research.get(name);
        if (!d) throw new Error(`no research ${name}`);
        const all = research.revisions(name);
        const shown = revision ? all.find((v) => v.n === revision) : all.at(-1);
        if (revision && !shown) throw new Error(`research ${name} has no revision ${revision}`);
        return {
          ...brief(d),
          revision: shown?.n ?? null,
          text: shown?.text ?? "",
          history: all.map((v) => ({
            n: v.n,
            prompt: v.prompt,
            job_id: v.job_id,
            created_at: new Date(v.created_at).toISOString(),
          })),
          file: research.filePath(name),
        };
      },
    ),
    tool(
      "set_research_status",
      "Reopen a research document (open), mark it answered, or mark it superseded by another document. A new revision already sets answered. No confirmation needed.",
      z.object({
        name: z.string(),
        status: ResearchStatus,
        superseded_by: z
          .string()
          .optional()
          .describe("Required for superseded: the replacing document's name."),
      }),
      async ({ name, status, superseded_by }) =>
        brief(research.setStatus(name, status, superseded_by ?? "")),
    ),
    tool(
      "link_research",
      "Add issues or pull requests to a research document's links, as owner/name#N or GitHub URLs. References in a revision's text are linked on their own. No confirmation needed.",
      z.object({ name: z.string(), links: z.array(z.string()).min(1) }),
      async ({ name, links }) => brief(research.link(name, links)),
    ),
  ];
}
