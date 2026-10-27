import { z } from "zod";
import { JOB_EVENT_TYPES, JobInput, Profile } from "../shared/jobs.ts";
import {
  DEFAULT_RESEARCH_BUDGET,
  ResearchName,
  ResearchStatus,
  StartResearch,
} from "../shared/research.ts";
import { RepoSettings, SETTING_SPECS } from "../shared/settings.ts";
import {
  type Action,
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
} from "./actions.ts";
import {
  activeResearchJob,
  describeResearch,
  needsConfirmation,
  startResearch,
} from "./agents/research.ts";
import type { DashboardCache, GitHub } from "./github.ts";
import { chooseHarness, HARNESSES, type Harness, monthStart } from "./harness.ts";
import type { HealthCheck } from "./health.ts";
import type { JobStore } from "./jobs.ts";
import { classify, type PullRow } from "./mergeable.ts";
import type { Pause } from "./pause.ts";
import { PROFILES } from "./profiles.ts";
import type { ToolSpec } from "./providers/types.ts";
import { RECORD_KINDS, type RecordStore } from "./records.ts";
import type { RepoProfiles } from "./repoprofile.ts";
import type { RepoList } from "./repos.ts";
import type { ResearchStore } from "./research.ts";
import type { RepoSettingsStore } from "./settings.ts";
import type { Watch } from "./watch.ts";
import { encodeRef, writeNote } from "./writes.ts";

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

type CommentRow = {
  user: { login: string } | null;
  body: string | null;
  created_at: string;
  html_url: string;
};

type ContentRow = {
  type: string;
  name: string;
  path: string;
  size: number;
  sha: string;
  html_url: string;
  content?: string;
  encoding?: string;
};

const COMMENT_LIMIT = 2000;
const DIFF_LIMIT = 20_000;
const FILE_LIMIT = 20_000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n(clipped)` : s);
const tail = (s: string, n: number) => (s.length > n ? `(clipped)\n${s.slice(-n)}` : s);

/**
 * Read-only GitHub tools. Writes are in `writeTools`, each behind a confirmation in the chat.
 * `own` adds fio's own review verdicts and check results to the PR reads.
 */
export function githubTools(
  gh: GitHub,
  dashboard: DashboardCache,
  own: { watch?: Pick<Watch, "reviewsFor" | "checksAt">; jobs?: Pick<JobStore, "get"> } = {},
): Tool[] {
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
      "Issues in a repo, newest updated first: open by default, or closed or all. A query searches titles and bodies through GitHub search, so a duplicate check sees closed issues too. Pull requests are left out unless include_pulls is set.",
      z.object({
        repo: Repo,
        state: z.enum(["open", "closed", "all"]).default("open"),
        query: z.string().trim().optional().describe("Words to search for."),
        labels: z.string().optional().describe("Comma-separated label names to filter by."),
        include_pulls: z.boolean().default(false),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ repo, state, query, labels, include_pulls, limit }) => {
        let rows: IssueRow[];
        if (query) {
          const q = [
            query,
            `repo:${repo}`,
            state === "all" ? "" : `state:${state}`,
            include_pulls ? "" : "is:issue",
            ...(labels ?? "")
              .split(",")
              .map((l) => l.trim())
              .filter(Boolean)
              .map((l) => `label:"${l}"`),
          ]
            .filter(Boolean)
            .join(" ");
          rows = (
            await gh.rest<{ items: IssueRow[] }>("/search/issues", {
              q,
              per_page: limit,
              sort: "updated",
            })
          ).items;
        } else {
          rows = await gh.rest<IssueRow[]>(`/repos/${repo}/issues`, {
            state,
            per_page: limit,
            sort: "updated",
            ...(labels ? { labels } : {}),
          });
        }
        return rows
          .filter((r) => include_pulls || !r.pull_request)
          .map((r) => ({
            repo,
            number: r.number,
            title: r.title,
            kind: r.pull_request ? "pull" : "issue",
            state: r.state,
            labels: r.labels.map((l) => l.name),
            author: r.user?.login ?? "",
            updated_at: r.updated_at,
          }));
      },
    ),
    tool(
      "get_issue",
      "One issue or pull request with its body, labels, and conversation comments (the latest 30, each clipped). For a pull request's code review, get_pull_reviews.",
      z.object({
        repo: Repo,
        number: z.number().int().positive(),
        comments: z.boolean().default(true).describe("Include the conversation comments."),
      }),
      async ({ repo, number, comments }) => {
        const r = await gh.rest<IssueRow>(`/repos/${repo}/issues/${number}`);
        const thread =
          comments && (r.comments ?? 0) > 0
            ? await gh.rest<CommentRow[]>(`/repos/${repo}/issues/${number}/comments`, {
                per_page: 100,
              })
            : [];
        return {
          repo,
          number: r.number,
          title: r.title,
          kind: r.pull_request ? "pull" : "issue",
          state: r.state,
          labels: r.labels.map((l) => l.name),
          author: r.user?.login ?? "",
          comments: r.comments ?? 0,
          url: r.html_url,
          body: r.body ?? "",
          ...(comments
            ? {
                thread: thread.slice(-30).map((c) => ({
                  author: c.user?.login ?? "",
                  at: c.created_at,
                  url: c.html_url,
                  body: clip(c.body ?? "", COMMENT_LIMIT),
                })),
              }
            : {}),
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
    tool(
      "get_pull_diff",
      `The patch of a pull request, every file or one path, capped at ${DIFF_LIMIT} characters. A file GitHub sends no patch for (binary, or too large) says so.`,
      z.object({
        repo: Repo,
        number: z.number().int().positive(),
        path: z.string().optional().describe("One file's path; all files when omitted."),
      }),
      async ({ repo, number, path }) => {
        const rows = await gh.rest<
          {
            filename: string;
            status: string;
            additions: number;
            deletions: number;
            patch?: string;
          }[]
        >(`/repos/${repo}/pulls/${number}/files`, { per_page: 100 });
        const files = path ? rows.filter((f) => f.filename === path) : rows;
        if (path && !files.length) throw new Error(`${repo}#${number} does not change ${path}`);
        let left = DIFF_LIMIT;
        let truncated = false;
        const out = files.map((f) => {
          const patch = f.patch ?? "";
          const shown = patch.slice(0, Math.max(0, left));
          left -= shown.length;
          if (shown.length < patch.length) truncated = true;
          return {
            file: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            patch: f.patch === undefined ? "(no patch from GitHub)" : shown,
          };
        });
        return { repo, number, files: out, truncated };
      },
    ),
    tool(
      "get_pull_reviews",
      "Reviews and line comments on a pull request, and fio's own recorded review verdicts per head commit, with which head is current.",
      z.object({ repo: Repo, number: z.number().int().positive() }),
      async ({ repo, number }) => {
        const [pr, reviews, comments] = await Promise.all([
          gh.rest<{ title: string; head: { sha: string } }>(`/repos/${repo}/pulls/${number}`),
          gh.rest<
            {
              id: number;
              user: { login: string } | null;
              state: string;
              body: string | null;
              submitted_at?: string;
              commit_id: string;
              html_url: string;
            }[]
          >(`/repos/${repo}/pulls/${number}/reviews`, { per_page: 100 }),
          gh.rest<
            {
              id: number;
              user: { login: string } | null;
              path: string;
              line?: number | null;
              original_line?: number | null;
              body: string;
              commit_id: string;
              in_reply_to_id?: number;
              html_url: string;
            }[]
          >(`/repos/${repo}/pulls/${number}/comments`, { per_page: 100 }),
        ]);
        const head = pr.head.sha;
        return {
          repo,
          number,
          title: pr.title,
          head,
          reviews: reviews.map((r) => ({
            id: r.id,
            author: r.user?.login ?? "",
            state: r.state,
            at: r.submitted_at ?? "",
            commit: r.commit_id,
            current: r.commit_id === head,
            url: r.html_url,
            body: clip(r.body ?? "", COMMENT_LIMIT),
          })),
          comments: comments.map((c) => ({
            id: c.id,
            author: c.user?.login ?? "",
            path: c.path,
            line: c.line ?? c.original_line ?? null,
            reply_to: c.in_reply_to_id ?? null,
            current: c.commit_id === head,
            url: c.html_url,
            body: clip(c.body, COMMENT_LIMIT),
          })),
          fio: (own.watch?.reviewsFor(repo, number) ?? []).map((r) => ({
            sha: r.sha,
            current: r.sha === head,
            harness: r.harness,
            verdict: r.verdict,
            job_id: r.job_id,
            at: new Date(r.at).toISOString(),
          })),
        };
      },
    ),
    tool(
      "get_checks",
      "Check runs and commit statuses on a ref (a branch, tag, or sha) from GitHub, and fio's own check results on that commit with the failing output tail.",
      z.object({ repo: Repo, ref: z.string().trim().min(1) }),
      async ({ repo, ref }) => {
        const commit = await gh.rest<{ sha: string }>(`/repos/${repo}/commits/${encodeRef(ref)}`);
        const sha = commit.sha;
        const [runs, status] = await Promise.all([
          gh.rest<{
            check_runs: {
              name: string;
              status: string;
              conclusion: string | null;
              html_url: string;
              output?: { title?: string | null; summary?: string | null };
            }[];
          }>(`/repos/${repo}/commits/${sha}/check-runs`, { per_page: 100 }),
          gh.rest<{
            state: string;
            statuses: {
              context: string;
              state: string;
              description: string | null;
              target_url: string | null;
            }[];
          }>(`/repos/${repo}/commits/${sha}/status`),
        ]);
        return {
          repo,
          ref,
          sha,
          runs: runs.check_runs.map((r) => ({
            name: r.name,
            status: r.status,
            conclusion: r.conclusion,
            url: r.html_url,
            title: r.output?.title ?? "",
            summary: clip(r.output?.summary ?? "", COMMENT_LIMIT),
          })),
          status: status.state,
          statuses: status.statuses.map((x) => ({
            context: x.context,
            state: x.state,
            description: x.description ?? "",
            url: x.target_url ?? "",
          })),
          fio: (own.watch?.checksAt(repo, sha) ?? []).map((c) => {
            const job = own.jobs?.get(c.job_id);
            return {
              number: c.number,
              result: c.result,
              job_id: c.job_id,
              at: new Date(c.at).toISOString(),
              done: job?.result?.done ?? "",
              ...(c.result === "fail" ? { output: tail(job?.result?.blockers ?? "", 4000) } : {}),
            };
          }),
        };
      },
    ),
    tool(
      "read_file",
      `A file from a repo at a ref (the default branch when omitted), capped at ${FILE_LIMIT} characters; a directory lists its entries.`,
      z.object({
        repo: Repo,
        path: z.string().default("").describe("Path in the repo; the root when empty."),
        ref: z.string().optional().describe("Branch, tag, or sha."),
      }),
      async ({ repo, path, ref }) => {
        const clean = path.replace(/^\/+|\/+$/g, "");
        const r = await gh.rest<ContentRow | ContentRow[]>(
          `/repos/${repo}/contents${clean ? `/${encodeRef(clean)}` : ""}`,
          ref ? { ref } : {},
        );
        if (Array.isArray(r))
          return {
            repo,
            path: clean,
            ref: ref ?? "",
            type: "dir",
            entries: r.map((e) => ({ name: e.name, path: e.path, type: e.type, size: e.size })),
          };
        if (r.type !== "file")
          return { repo, path: r.path, ref: ref ?? "", type: r.type, size: r.size };
        if (r.encoding !== "base64" || r.content === undefined)
          return {
            repo,
            path: r.path,
            ref: ref ?? "",
            type: "file",
            size: r.size,
            url: r.html_url,
            content: "(too large for the contents API; ask a worker to read it)",
          };
        const text = Buffer.from(r.content, "base64").toString("utf8");
        return {
          repo,
          path: r.path,
          ref: ref ?? "",
          type: "file",
          size: r.size,
          sha: r.sha,
          url: r.html_url,
          truncated: text.length > FILE_LIMIT,
          content: text.slice(0, FILE_LIMIT),
        };
      },
    ),
    tool(
      "search_code",
      "Search a repo's code on its default branch through GitHub code search. Returns paths; read_file for the contents.",
      z.object({
        repo: Repo,
        query: z.string().trim().min(1),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ repo, query, limit }) => {
        const r = await gh.rest<{
          total_count: number;
          items: { path: string; html_url: string }[];
        }>("/search/code", { q: `${query} repo:${repo}`, per_page: limit });
        return {
          repo,
          query,
          total: r.total_count,
          files: r.items.map((i) => ({ path: i.path, url: i.html_url })),
        };
      },
    ),
    tool(
      "list_commits",
      "Recent commits on a branch (the default branch when omitted), newest first.",
      z.object({
        repo: Repo,
        ref: z.string().optional().describe("Branch, tag, or sha to list from."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ repo, ref, limit }) => {
        const rows = await gh.rest<
          {
            sha: string;
            html_url: string;
            commit: { message: string; author: { name: string; date: string } | null };
            author: { login: string } | null;
          }[]
        >(`/repos/${repo}/commits`, { per_page: limit, ...(ref ? { sha: ref } : {}) });
        return rows.map((c) => ({
          repo,
          sha: c.sha,
          subject: c.commit.message.split("\n")[0] ?? "",
          author: c.author?.login ?? c.commit.author?.name ?? "",
          at: c.commit.author?.date ?? "",
          url: c.html_url,
        }));
      },
    ),
    tool(
      "list_releases",
      "Releases of a repo, newest first, and its latest tags.",
      z.object({ repo: Repo, limit: z.number().int().min(1).max(30).default(10) }),
      async ({ repo, limit }) => {
        const [releases, tags] = await Promise.all([
          gh.rest<
            {
              tag_name: string;
              name: string | null;
              draft: boolean;
              prerelease: boolean;
              published_at: string | null;
              html_url: string;
            }[]
          >(`/repos/${repo}/releases`, { per_page: limit }),
          gh.rest<{ name: string; commit: { sha: string } }[]>(`/repos/${repo}/tags`, {
            per_page: limit,
          }),
        ]);
        return {
          repo,
          releases: releases.map((r) => ({
            tag: r.tag_name,
            name: r.name ?? "",
            draft: r.draft,
            prerelease: r.prerelease,
            published_at: r.published_at ?? "",
            url: r.html_url,
          })),
          tags: tags.map((t) => ({ name: t.name, sha: t.commit.sha })),
        };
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
          input: profile ? { ...input.input, profile } : input.input,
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
    tool(
      "job_events",
      "The event stream of a job (progress, text, usage, status), the last ones by default. after reads on from an event id.",
      z.object({
        id: z.string().describe("Job id or a unique prefix."),
        tail: z.number().int().min(1).max(200).default(50),
        after: z.number().int().min(0).default(0).describe("Only events after this event id."),
        type: z.enum(JOB_EVENT_TYPES).optional(),
      }),
      async ({ id, tail: n, after, type }) => {
        const j = jobs.find(id);
        if (!j) throw new Error(`no job ${id}`);
        const all = jobs.eventsOf(j.id, after, 5000).filter((e) => !type || e.type === type);
        return {
          id: j.id,
          kind: j.kind,
          project: j.project,
          status: j.status,
          total: all.length,
          events: all.slice(-n).map((e) => ({
            id: e.id,
            type: e.type,
            text: clip(e.text, COMMENT_LIMIT),
            ...(Object.keys(e.data).length ? { data: e.data } : {}),
            at: new Date(e.created_at).toISOString(),
          })),
        };
      },
    ),
    tool(
      "answer_attention",
      "Answer a question, approval, or choice from a job report, as the Jobs panel does. A choice or approval takes one of its options (yes or no for an approval without options). Only when the person has given the answer.",
      z.object({
        job: z.string().describe("Job id or a unique prefix."),
        item: z.string().describe("The attention item's id."),
        answer: z.string().trim().min(1),
      }),
      async ({ job, item, answer }) => {
        const j = jobs.find(job);
        if (!j) throw new Error(`no job ${job}`);
        const items = j.result?.attention ?? [];
        const a = items.find((x) => x.id === item);
        if (!a)
          throw new Error(
            `job ${j.id} has no attention item ${item}: ${items.map((x) => x.id).join(", ") || "none"}`,
          );
        if (a.answer !== null) throw new Error(`${a.id} is already answered: ${a.answer}`);
        const options = a.options.length ? a.options : a.kind === "approval" ? ["yes", "no"] : [];
        let value = answer;
        if (options.length && a.kind !== "question" && a.kind !== "discuss") {
          const match = options.find((o) => o.toLowerCase() === answer.toLowerCase());
          if (!match) throw new Error(`${a.id} takes one of: ${options.join(", ")}`);
          value = match;
        }
        jobs.answer(j.id, a.id, value);
        return {
          job: j.id,
          kind: j.kind,
          project: j.project,
          item: { id: a.id, kind: a.kind, text: a.text, answer: value },
        };
      },
    ),
    tool(
      "usage",
      "Jobs by harness and tokens by provider and model for a calendar month (UTC), for the round-robin budget picture. The current month by default.",
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "YYYY-MM")
          .optional(),
      }),
      async ({ month }) => {
        const since = month
          ? Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1)
          : monthStart();
        const d = new Date(since);
        const until = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
        return {
          month: d.toISOString().slice(0, 7),
          jobs_by_harness: jobs.harnessUsage(since, until),
          tokens: jobs.tokenUsage(since, until),
        };
      },
    ),
  ];
}

/** The checks `bb health` runs on the capo, as data. */
export function healthTools(checks: () => HealthCheck[]): Tool[] {
  return [
    tool(
      "health",
      "Whether fio is working: the capo, the watch loop's last tick, live workers, the queue, failures in the last hour, and what waits on the person. Each check is ok, warn, or fail.",
      z.object({}),
      async () => {
        const list = checks();
        return {
          level: list.some((c) => c.level === "fail")
            ? "fail"
            : list.some((c) => c.level === "warn")
              ? "warn"
              : "ok",
          checks: list,
        };
      },
    ),
  ];
}

/**
 * Acting on a pending write card from the chat, for "yes, file it". `confirm` is the same path
 * the card's button takes. A card proposed in this turn is not confirmed in it: the person
 * answers in a later message.
 */
export function actionTools(
  actions: ActionStore,
  confirm: (id: string) => Promise<Action | undefined>,
  proposedThisTurn: ReadonlySet<string>,
): Tool[] {
  const pending = (id: string) => {
    const a = actions.find(id);
    if (!a) throw new Error(`no action ${id}`);
    if (a.status !== "proposed") throw new Error(`${a.id} is already ${a.status}: ${a.summary}`);
    return a;
  };
  const view = (a: Action | undefined) =>
    a && {
      id: a.id,
      kind: a.kind,
      summary: a.summary,
      status: a.status,
      result: a.result,
      error: a.error,
    };
  return [
    tool(
      "confirm_action",
      "Confirm a pending write card by id (a prefix is enough), the same as its Confirm button. Only when the person has said yes to that card in their message; never for a card proposed in this reply.",
      z.object({ id: z.string().min(1) }),
      async ({ id }) => {
        const a = pending(id);
        if (proposedThisTurn.has(a.id))
          throw new Error(
            `${a.id} was proposed in this reply; the person confirms it in a later message`,
          );
        const done = await confirm(a.id);
        return done && { ...view(done), note: writeNote(done) };
      },
    ),
    tool(
      "dismiss_action",
      "Dismiss a pending write card by id (a prefix is enough), the same as its Dismiss button. Nothing is written.",
      z.object({ id: z.string().min(1) }),
      async ({ id }) => view(actions.dismiss(pending(id).id)),
    ),
  ];
}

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

function settingChoices(key: string): string {
  const spec = SETTING_SPECS.find((s) => s.key === key);
  return spec?.choices ? spec.choices.map((c) => c.value).join(", ") : "a whole number of lines";
}

/** A repo's rules as the watch loop applies them, read freely. */
export function settingsTools(
  settings: RepoSettingsStore,
  privateOf: (repo: string) => Promise<boolean>,
): Tool[] {
  return [
    tool(
      "get_repo_settings",
      "A repo's rules for the watch loop: for each step act (fio does it), ask (a card in Needs you), or off (never proposed), plus merge method, branch deletion, harness, and the large diff threshold. Shows the current value, the default, and the choices. Contributor work, CI and deploy changes, fio's own rules, failed attempts, and releases always ask.",
      z.object({ repo: Repo }),
      async ({ repo }) => {
        const view = settings.view(repo, await privateOf(repo));
        return {
          repo: view.repo,
          private: view.private,
          settings: SETTING_SPECS.map((s) => ({
            key: s.key,
            label: s.label,
            value: view.settings[s.key],
            default: view.defaults[s.key],
            choices: s.choices?.map((c) => c.value) ?? "lines",
          })),
        };
      },
    ),
  ];
}

/** Acting on the watch loop's proposals from the chat, the same as the panel's buttons. */
export function watchTools(watch: Watch, dashboard: DashboardCache): Tool[] {
  return [
    tool(
      "run_watch",
      "Run the watch loop now on fresh repo state. dry (the default) only shows the plan: each candidate with its verdict (act, ask, skip), rule, and reason. dry false runs a tick, the same as the timer: acts are queued and asks proposed.",
      z.object({ dry: z.boolean().default(true) }),
      async ({ dry }) => {
        const d = await dashboard.get(true);
        const touched = dry ? [] : await watch.tick(d, Date.now(), "chat");
        const candidates = dry ? watch.preview(d) : (watch.last?.candidates ?? []);
        return {
          dry,
          error: d.error,
          candidates: candidates.map((c) => ({
            repo: `${c.repo.owner}/${c.repo.name}`,
            action: c.action,
            number: c.number,
            title: c.title,
            ...c.decision,
          })),
          touched: touched.map((w) => ({
            id: w.id,
            status: w.status,
            action: w.action,
            repo: w.repo,
            number: w.number,
            title: w.title,
            job_id: w.job_id,
          })),
        };
      },
    ),
    tool(
      "list_work",
      "What the watch loop proposed, queued, or skipped lately, with reasons. Context contains the target facts, current-head verdicts, recommendation, related items, and what approval and dismissal do. Open proposals always come first and in full. error is why the last attempt did not land, with GitHub's status and message.",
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
            reason: w.status === "proposed" ? (w.context?.waiting ?? w.reason) : w.reason,
            context: w.context,
            url: w.url,
            job_id: w.job_id,
            error: w.error,
          }),
        ),
    ),
    tool(
      "approve_work",
      "Approve a proposal from the watch loop by id (a prefix is enough): merges or marks ready immediately, or queues the job described by context.approve.",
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
/** Repo profiles (#133): what jobs in a repo get ahead of their task. */
export function profileTools(profiles: RepoProfiles, seed: (repo: string) => boolean): Tool[] {
  return [
    tool(
      "get_repo_profile",
      "What fio has learned about a repo, as every job there reads it: commands, conventions, hot files, gotchas, and toolchain, with recent revisions and the job each came from. A repo with no profile yet has a seed queued.",
      z.object({
        repo: Repo,
        revisions: z.number().int().min(0).max(20).default(5),
      }),
      async ({ repo, revisions }) => {
        const queued = !profiles.seeded(repo) && seed(repo);
        const p = profiles.get(repo);
        if (!p)
          return {
            repo,
            profile: null,
            note: queued
              ? "no profile yet; a seed is queued"
              : "no profile yet, and no new seed queued (not a managed repo, or one was queued within the hour)",
          };
        return {
          ...p,
          ...(queued ? { note: "the baseline seed is queued" } : {}),
          revisions: profiles.revisions(repo, revisions).map(({ n, source, job_id, at }) => ({
            n,
            source,
            job_id,
            at: new Date(at).toISOString(),
          })),
        };
      },
    ),
  ];
}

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

/**
 * Starting research. A write-up or a read within the default budget is queued at once, like
 * a note; a prototype or a bigger budget only records a proposal, confirmed in the chat.
 */
export function startResearchTool(
  research: ResearchStore,
  jobs: JobStore,
  actions: ActionStore,
  onProposal: (id: string) => void,
): Tool {
  return tool(
    "start_research",
    `Start a research job: a new question, a follow_up on a research document by name, or a name alone to run its question again. The write-up becomes the document's next revision when the job finishes. Modes: write-up (a subagent, from what fio knows; the default), read (an agent reads a repo, no edits), prototype (an agent tries things in a scratch worktree). write-up and read within the default budget (${DEFAULT_RESEARCH_BUDGET.minutes} minutes, ${DEFAULT_RESEARCH_BUDGET.tokens} tokens) start at once; a prototype or a bigger budget proposes a card, and nothing runs until the person confirms it. A research job never pushes or writes to GitHub. sprites is refused for now.`,
    StartResearch,
    async (input) => {
      if (input.sprites) throw new Error("research jobs cannot create Sprites yet");
      const why = needsConfirmation(input);
      if (!why) {
        const { job, document } = startResearch({ research, jobs }, input);
        return {
          job: job.id,
          kind: job.kind,
          research: document.name,
          mode: input.mode,
          status: job.status,
        };
      }
      // Check now what confirming would check, so a card is never proposed that cannot run.
      if (input.question && input.name && research.get(input.name))
        throw new Error(`research ${input.name} exists; ask a follow_up on it instead`);
      if (!input.question && !research.get(input.name ?? ""))
        throw new Error(`no research ${input.name}`);
      const active = input.name ? activeResearchJob(jobs, input.name) : undefined;
      if (active)
        throw new Error(
          `job ${active.id.slice(0, 8)} is already ${active.status} on ${input.name}`,
        );
      const a = actions.propose("start_research", input, `${describeResearch(input)} (${why})`);
      onProposal(a.id);
      return {
        proposed: a.id,
        status: "awaiting confirmation",
        why,
        note: "Nothing runs until the person confirms the card in the chat. Say in your text what you proposed and why.",
      };
    },
  );
}

/** Local vocabulary changes are reversible, like editing a note. */
export function tagTools(tags: import("./tags.ts").TagStore): Tool[] {
  const Name = z.string().trim().min(1).max(200);
  return [
    tool(
      "search_by_tags",
      "Find stored items by canonical tags or aliases. At depth 0 require every tag; at depths 1 to 3 include graph neighbors, with direct matches first. Item keys can be passed to tag_item.",
      z.object({
        tags: z.array(Name).min(1).max(12),
        expand: z.number().int().min(0).max(3).default(0),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      async ({ tags: names, expand, limit }) => tags.search(names, expand, limit),
    ),
    tool(
      "list_tags",
      "The shared vocabulary: canonical names, aliases, descriptions, counts, and proposed synonym merges. Optionally inspect one tag's graph neighbors.",
      z.object({ tag: Name.optional() }),
      async ({ tag }) => ({
        tags: tags.list(),
        neighbors: tag ? tags.neighbors(tag) : [],
        proposed_merges: tags.proposals(),
        failed_items: tags.failures(),
        ...tags.status(),
      }),
    ),
    tool(
      "tag_item",
      "Add manual tags to a stored item by its stable key (record:, job:, message:, work:, action:, issue: or pr:). Automatic updates preserve these tags.",
      z.object({ item: z.string().min(1), tags: z.array(Name).min(1).max(30) }),
      async ({ item, tags: names }) => ({ tags: tags.tagItem(item, names) }),
    ),
    tool(
      "merge_tags",
      "Merge a source tag into a target, preserving item assignments, aliases, and relations. Old names remain searchable aliases.",
      z.object({ source: Name, target: Name }),
      async ({ source, target }) => ({ name: tags.merge(source, target) }),
    ),
    tool(
      "rename_tag",
      "Rename a canonical tag, retaining the old name as an alias.",
      z.object({ name: Name, next: Name }),
      async ({ name, next }) => ({ name: tags.rename(name, next) }),
    ),
    tool(
      "describe_tag",
      "Create or describe a tag and add synonymous aliases. Distinct existing tags must be merged explicitly.",
      z.object({
        name: Name,
        aliases: z.array(Name).max(20).default([]),
        description: z.string().max(300).default(""),
      }),
      async ({ name, aliases, description }) => ({ name: tags.define(name, aliases, description) }),
    ),
    tool(
      "retry_tagging",
      "Retry pending topic classification after fixing a provider failure. Optionally restrict to one item key.",
      z.object({ item: z.string().min(1).optional() }),
      async ({ item }) => ({ retried: tags.retry(item) }),
    ),
    tool(
      "relate_tags",
      "Add an explicit graph relation, for example elixir under beam or sprites under fly. Relations expand queries in either direction.",
      z.object({ from: Name, to: Name, relation: z.string().min(1).max(100) }),
      async ({ from, to, relation }) => {
        tags.relate(from, to, relation);
        return { ok: true };
      },
    ),
  ];
}

/**
 * The global pause from the chat: "pause fio for two hours". Pausing and resuming are
 * reversible and stop no running job, so they act at once rather than proposing a card.
 */
export function pauseTools(pause: Pause): Tool[] {
  return [
    tool(
      "pause_fio",
      "Pause all of fio's automatic work: watch passes stop queuing jobs and workers stop claiming; running jobs finish, the chat keeps working, and confirmed writes still run. Optionally for a number of hours, after which it resumes on its own, and with a reason the dashboard shows.",
      z.object({
        hours: z
          .number()
          .positive()
          .max(168)
          .optional()
          .describe("Resume on its own after this many hours; omit to pause until resumed."),
        reason: z.string().max(200).optional(),
      }),
      async ({ hours, reason }) =>
        pause.pause({
          until: hours ? Date.now() + hours * 3_600_000 : null,
          reason: reason ?? "",
          by: "capo",
        }),
    ),
    tool(
      "resume_fio",
      "Resume fio's automatic work after a pause: watch passes and claims start again at once.",
      z.object({}),
      async () => pause.resume("capo"),
    ),
  ];
}
