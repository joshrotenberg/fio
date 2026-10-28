import { z } from "zod";
import type { DashboardCache, GitHub } from "../github.ts";
import type { JobStore } from "../jobs.ts";
import type { Watch } from "../watch.ts";
import { encodeRef } from "../writes.ts";

import { COMMENT_LIMIT, clip, Repo, type Tool, tool } from "./shared.ts";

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

const DIFF_LIMIT = 20_000;
const FILE_LIMIT = 20_000;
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
