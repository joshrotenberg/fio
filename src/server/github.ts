import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CheckState,
  Dashboard,
  GitHubIdentity,
  PullSummary,
  RepoStatus,
} from "../shared/schema.ts";
import { classifyRelease, enrichRelease, pendingReleases, releaseOverrides } from "./releases.ts";

/** What the app needs from GitHub. Tests fake this; `GitHubApi` is the real one. */
export interface GitHub {
  readonly configured: boolean;
  login(): Promise<string | null>;
  identity?(): Promise<GitHubIdentity>;
  dashboard(repos: string[]): Promise<RepoStatus[]>;
  rest<T = unknown>(path: string, params?: Record<string, string | number>): Promise<T>;
  /** A write: POST with a JSON body. Only called after a confirmed action. */
  post<T = unknown>(path: string, body: Record<string, unknown>): Promise<T>;
  /** Any other write (PUT, PATCH, DELETE). Only called after a confirmed or decided action. */
  request<T = unknown>(method: string, path: string, body?: Record<string, unknown>): Promise<T>;
  graphql<T>(
    query: string,
    variables?: Record<string, unknown>,
    options?: { allowNotFound?: boolean },
  ): Promise<T>;
}

export class GitHubError extends Error {}

/** The token from the environment, the data dir, or the gh CLI, in that order. */
export function findGitHubToken(dataDir: string, env = process.env): string {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  const file = join(dataDir, "github.token");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const REPO_FIELDS = `
fragment RepoFields on Repository {
  nameWithOwner url isPrivate pushedAt squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
  defaultBranchRef { name }
  issues(states: OPEN) { totalCount }
  pullRequests(states: OPEN, first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
    nodes {
      number title url isDraft createdAt authorAssociation updatedAt headRefName headRefOid baseRefOid baseRefName mergeable reviewDecision additions deletions body
      autoMergeRequest { enabledAt }
      author { login __typename }
      labels(first: 10) { nodes { name } }
      files(first: 100) { totalCount nodes { path } }
      closingIssuesReferences(first: 10) { nodes { number } }
      commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state } } } }
    }
  }
  openIssues: issues(states: OPEN, first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
    nodes {
      number title url createdAt authorAssociation updatedAt
      author { login __typename }
      labels(first: 10) { nodes { name } }
      closedByPullRequestsReferences(first: 5) { nodes { number state } }
    }
  }
}`;

type RepoNode = {
  nameWithOwner: string;
  url: string;
  isPrivate: boolean;
  squashMergeAllowed?: boolean;
  mergeCommitAllowed?: boolean;
  rebaseMergeAllowed?: boolean;
  pushedAt: string;
  defaultBranchRef: { name: string } | null;
  issues: { totalCount: number };
  pullRequests: {
    nodes: {
      number: number;
      title: string;
      url: string;
      isDraft: boolean;
      autoMergeRequest?: { enabledAt: string } | null;
      updatedAt: string;
      createdAt?: string;
      authorAssociation?: string;
      headRefName: string;
      headRefOid: string;
      baseRefOid?: string;
      baseRefName?: string;
      mergeable: string;
      reviewDecision: string | null;
      additions: number;
      deletions: number;
      body: string | null;
      author: { login: string; __typename?: string } | null;
      labels: { nodes: { name: string }[] };
      files: { nodes: { path: string }[]; totalCount?: number } | null;
      closingIssuesReferences?: { nodes: { number: number }[] };
      commits: {
        totalCount: number;
        nodes: { commit: { statusCheckRollup: { state: string } | null } }[];
      };
    }[];
  };
  openIssues: {
    nodes: {
      number: number;
      title: string;
      url: string;
      updatedAt: string;
      createdAt?: string;
      authorAssociation?: string;
      author: { login: string; __typename?: string } | null;
      labels: { nodes: { name: string }[] };
      closedByPullRequestsReferences: { nodes: { number: number; state: string }[] };
    }[];
  };
};

export class GitHubApi implements GitHub {
  private token: string;
  private releaseConfig = releaseOverrides();
  readonly configured: boolean;

  constructor(token: string) {
    this.token = token;
    this.configured = Boolean(token);
  }

  private headers() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "fio",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  async rest<T = unknown>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    const url = new URL(`https://api.github.com${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await fetch(url, { headers: this.headers() });
    if (!res.ok) throw new GitHubError(`GitHub ${res.status} for ${path}`);
    return (await res.json()) as T;
  }

  async post<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { ...this.headers(), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new GitHubError(
        `GitHub ${res.status} for ${method} ${path}: ${(await res.text()).slice(0, 300)}`,
      );
    }
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  async graphql<T>(
    query: string,
    variables: Record<string, unknown> = {},
    options: { allowNotFound?: boolean } = {},
  ): Promise<T> {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new GitHubError(`GitHub GraphQL ${res.status}`);
    const body = (await res.json()) as {
      data?: T;
      errors?: { message: string; type?: string; path?: (string | number)[] }[];
    };
    // Opt-in for reference batches: GitHub returns null at a NOT_FOUND path while
    // keeping unrelated aliases usable. Other callers and errors remain strict.
    if (
      body.errors?.length &&
      !(options.allowNotFound && body.errors.every((e) => e.type === "NOT_FOUND" && e.path?.length))
    ) {
      throw new GitHubError(body.errors.map((e) => e.message).join("; "));
    }
    if (!body.data) throw new GitHubError("GitHub GraphQL returned no data");
    return body.data;
  }

  async login(): Promise<string | null> {
    if (!this.configured) return null;
    const data = await this.graphql<{ viewer: { login: string } }>("{ viewer { login } }");
    return data.viewer.login;
  }

  async identity(): Promise<GitHubIdentity> {
    if (!this.configured) return { login: null, scopes: null };
    const res = await fetch("https://api.github.com/user", { headers: this.headers() });
    if (!res.ok) throw new GitHubError(`GitHub ${res.status} for /user`);
    const data = (await res.json()) as { login: string };
    const scopes = res.headers.get("x-oauth-scopes");
    return {
      login: data.login,
      scopes:
        scopes === null
          ? null
          : scopes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
    };
  }

  /** One GraphQL request for every repo: open PRs with check state, open issues, last push. */
  async dashboard(repos: string[]): Promise<RepoStatus[]> {
    if (!repos.length) return [];
    const parts = repos.map((full, i) => {
      const [owner, name] = full.split("/");
      return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ...RepoFields }`;
    });
    const data = await this.graphql<Record<string, RepoNode | null>>(
      `${REPO_FIELDS}\nquery { ${parts.join("\n")} }`,
    );
    const statuses = repos.flatMap((_full, i) => {
      const node = data[`r${i}`];
      return node ? [toStatus(node)] : [];
    });
    return Promise.all(
      statuses.map(async (r) => {
        const full = `${r.owner}/${r.name}`;
        const pulls = await Promise.all(
          r.pulls.map((p) =>
            enrichRelease(
              this,
              full,
              r.default_branch,
              classifyRelease(p, this.releaseConfig[full]),
            ),
          ),
        );
        return pendingReleases({ ...r, pulls });
      }),
    );
  }
}

function toStatus(n: RepoNode): RepoStatus {
  const [owner = "", name = ""] = n.nameWithOwner.split("/");
  return {
    owner,
    name,
    url: n.url,
    private: n.isPrivate,
    merge_methods:
      n.squashMergeAllowed === undefined ||
      n.mergeCommitAllowed === undefined ||
      n.rebaseMergeAllowed === undefined
        ? undefined
        : MERGE_METHODS.filter(
            (m) =>
              ({
                squash: n.squashMergeAllowed,
                merge: n.mergeCommitAllowed,
                rebase: n.rebaseMergeAllowed,
              })[m],
          ),
    default_branch: n.defaultBranchRef?.name ?? "main",
    pushed_at: n.pushedAt,
    open_issues: n.issues.totalCount,
    pulls: n.pullRequests.nodes.map((p) => ({
      number: p.number,
      title: p.title,
      url: p.url,
      draft: p.isDraft,
      auto_merge: Boolean(p.autoMergeRequest),
      author: p.author?.login ?? "",
      author_type: p.author?.__typename,
      author_association: p.authorAssociation,
      created_at: p.createdAt,
      changed_files: p.files?.totalCount,
      linked_issues: p.closingIssuesReferences?.nodes.map((i) => i.number),
      branch: p.headRefName,
      checks: checkState(p.commits.nodes[0]?.commit.statusCheckRollup?.state),
      mergeable: mergeableOf(p.mergeable),
      review: reviewOf(p.reviewDecision),
      additions: p.additions,
      deletions: p.deletions,
      labels: p.labels.nodes.map((l) => l.name),
      files: (p.files?.nodes ?? []).map((f) => f.path),
      body: (p.body ?? "").slice(0, 60000),
      commits: p.commits.totalCount,
      head_sha: p.headRefOid,
      base_sha: p.baseRefOid,
      base_branch: p.baseRefName,
      updated_at: p.updatedAt,
    })),
    issues: n.openIssues.nodes.map((i) => ({
      number: i.number,
      title: i.title,
      url: i.url,
      author: i.author?.login ?? "",
      author_type: i.author?.__typename,
      author_association: i.authorAssociation,
      created_at: i.createdAt,
      labels: i.labels.nodes.map((l) => l.name),
      linked_prs: i.closedByPullRequestsReferences.nodes
        .filter((p) => p.state === "OPEN")
        .map((p) => p.number),
      updated_at: i.updatedAt,
    })),
  };
}

function mergeableOf(s: string): PullSummary["mergeable"] {
  return s === "MERGEABLE" ? "mergeable" : s === "CONFLICTING" ? "conflicting" : "unknown";
}

function reviewOf(s: string | null): PullSummary["review"] {
  switch (s) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "REVIEW_REQUIRED":
      return "review_required";
    default:
      return "none";
  }
}

export function checkState(s: string | undefined): CheckState {
  switch (s) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

/** The dashboard, cached for a minute so panels and the capo share one fetch. */
export class DashboardCache {
  private last: Dashboard | null = null;
  private lastKey = "";
  private latestKey = "";
  private inflight: { key: string; promise: Promise<Dashboard> } | null = null;

  private gh: GitHub;
  private repos: () => string[];
  private ttlMs: number;
  private observers = new Set<(dashboard: Dashboard) => void>();

  observe(listener: (dashboard: Dashboard) => void) {
    this.observers.add(listener);
    if (this.last) listener(this.last);
    return () => this.observers.delete(listener);
  }

  /** `repos` is read on every call, so a change to the list never serves or joins a fetch for the old one. */
  constructor(gh: GitHub, repos: () => string[], ttlMs = 60_000) {
    this.gh = gh;
    this.repos = repos;
    this.ttlMs = ttlMs;
  }

  async get(refresh = false): Promise<Dashboard> {
    const list = this.repos();
    const key = list.join(",");
    const fresh =
      this.last && this.lastKey === key && Date.now() - this.last.fetched_at < this.ttlMs;
    if (this.last && fresh && !refresh) return this.last;
    if (this.inflight?.key === key) return this.inflight.promise;
    const entry: { key: string; promise: Promise<Dashboard> } = {
      key,
      promise: this.fetch(list, key).finally(() => {
        if (this.inflight === entry) this.inflight = null;
      }),
    };
    this.inflight = entry;
    this.latestKey = key;
    return entry.promise;
  }

  private async fetch(list: string[], key: string): Promise<Dashboard> {
    const fetched_at = Date.now();
    let result: Dashboard;
    if (!this.gh.configured) {
      result = { repos: [], fetched_at, error: "GitHub token not configured" };
    } else {
      try {
        result = { repos: await this.gh.dashboard(list), fetched_at, error: null };
      } catch (e) {
        result = {
          repos: this.lastKey === key ? (this.last?.repos ?? []) : [],
          fetched_at,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }
    // A fetch for a list that has since changed must not replace a newer result.
    if (this.latestKey === key) {
      for (const observe of this.observers) observe(result);
      this.last = result;
      this.lastKey = key;
    }
    return result;
  }
}

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/**
 * The merge methods a repo allows, in fio's order of preference. GitHub reports them only to
 * tokens that can push; a missing field counts as allowed, and an unreadable repo allows all
 * three, so the merge itself says what GitHub refuses.
 */
export async function allowedMergeMethods(gh: GitHub, repo: string): Promise<MergeMethod[]> {
  const r = await gh
    .rest<{
      allow_squash_merge?: boolean;
      allow_merge_commit?: boolean;
      allow_rebase_merge?: boolean;
    }>(`/repos/${repo}`)
    .catch(() => ({}) as Record<string, never>);
  const allowed: Record<MergeMethod, boolean | undefined> = {
    squash: r.allow_squash_merge,
    merge: r.allow_merge_commit,
    rebase: r.allow_rebase_merge,
  };
  return MERGE_METHODS.filter((m) => allowed[m] !== false);
}

/**
 * Merge a pull request with the preferred method when the repo allows it, else the first
 * method it does allow. A repo that allows only rebase merges gets a rebase merge, not a 405.
 */
export async function mergePull(
  gh: GitHub,
  p: { repo: string; number: number; sha?: string; prefer?: MergeMethod },
): Promise<{ merged: boolean; sha: string; method: MergeMethod }> {
  const method = await pickMergeMethod(gh, p.repo, p.prefer);
  const merged = await gh.request<{ merged: boolean; sha: string }>(
    "PUT",
    `/repos/${p.repo}/pulls/${p.number}/merge`,
    { merge_method: method, ...(p.sha ? { sha: p.sha } : {}) },
  );
  return { merged: merged.merged, sha: merged.sha, method };
}

/** The preferred method when the repo allows it, else the first one it does allow. */
export async function pickMergeMethod(
  gh: GitHub,
  repo: string,
  prefer: MergeMethod = "squash",
): Promise<MergeMethod> {
  const allowed = await allowedMergeMethods(gh, repo);
  const method = allowed.includes(prefer) ? prefer : allowed[0];
  if (!method) throw new GitHubError(`${repo} allows no merge method fio can use`);
  return method;
}

/**
 * Whether GitHub can merge a PR into this branch on its own: the repo allows auto-merge and
 * the branch requires status checks, by branch protection or a ruleset. A read that fails
 * counts as no, so fio merges directly instead.
 */
export async function autoMergeAvailable(
  gh: GitHub,
  repo: string,
  branch: string,
): Promise<boolean> {
  const r = await gh
    .rest<{ allow_auto_merge?: boolean }>(`/repos/${repo}`)
    .catch(() => ({}) as { allow_auto_merge?: boolean });
  if (r.allow_auto_merge !== true) return false;
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  const b = await gh
    .rest<{
      protection?: { required_status_checks?: { contexts?: string[]; checks?: unknown[] } };
    }>(`/repos/${repo}/branches/${ref}`)
    .catch(() => ({}) as { protection?: undefined });
  const required = b.protection?.required_status_checks;
  if ((required?.contexts?.length ?? 0) + (required?.checks?.length ?? 0) > 0) return true;
  const rules = await gh
    .rest<{ type: string }[]>(`/repos/${repo}/rules/branches/${ref}`)
    .catch(() => [] as { type: string }[]);
  return Array.isArray(rules) && rules.some((rule) => rule.type === "required_status_checks");
}

/**
 * Turn on GitHub auto-merge for a PR, pinned to its head. GitHub refuses when the PR can
 * already merge ("clean status"); `autoMergeRefusedAsClean` tells that apart, so the caller
 * merges directly instead.
 */
export async function enableAutoMerge(
  gh: GitHub,
  p: { repo: string; number: number; sha: string; method: MergeMethod },
): Promise<void> {
  const [owner, name] = p.repo.split("/");
  const found = await gh.graphql<{ repository: { pullRequest: { id: string } } }>(
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }",
    { owner, name, number: p.number },
  );
  await gh.graphql(
    "mutation($id: ID!, $method: PullRequestMergeMethod!, $sha: GitObjectID) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $sha }) { pullRequest { number } } }",
    { id: found.repository.pullRequest.id, method: p.method.toUpperCase(), sha: p.sha },
  );
}

export function autoMergeRefusedAsClean(e: unknown): boolean {
  return e instanceof Error && /clean status|unstable status/i.test(e.message);
}
