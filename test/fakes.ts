import type { z } from "zod";
import type { GitHub } from "../src/server/github.ts";
import type {
  JsonRequest,
  Provider,
  StreamEvent,
  StreamRequest,
  Usage,
} from "../src/server/providers/types.ts";
import type { PullSummary, RepoStatus } from "../src/shared/schema.ts";

const usage: Usage = { input_tokens: 10, output_tokens: 5 };

/** A provider that plays back scripted turns, one per `stream` call. */
export class FakeProvider implements Provider {
  readonly id = "fake";
  readonly model = "fake-1";
  readonly capabilities: { tools: boolean; json: boolean };
  requests: StreamRequest[] = [];
  private turns: StreamEvent[][];

  constructor(turns: StreamEvent[][], tools = true) {
    this.turns = turns;
    this.capabilities = { tools, json: true };
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(req);
    const turn = this.turns.shift();
    if (!turn) throw new Error("no scripted turn left");
    for (const ev of turn) yield ev;
  }

  async json<T>(_req: JsonRequest, _schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }> {
    throw new Error("not scripted");
  }
}

export const text = (t: string): StreamEvent => ({ type: "text", text: t });
export const call = (id: string, name: string, input: Record<string, unknown>): StreamEvent => ({
  type: "tool_call",
  id,
  name,
  input,
});
export const done = (stop: "end" | "tool_calls" = "end"): StreamEvent => ({
  type: "done",
  stop,
  usage,
});

export const repo = (name: string, extra: Partial<RepoStatus> = {}): RepoStatus => ({
  owner: "josh",
  name,
  url: `https://github.com/josh/${name}`,
  private: true,
  default_branch: "main",
  pushed_at: "2026-10-23T10:00:00Z",
  open_issues: 3,
  pulls: [],
  issues: [],
  ...extra,
});

export const pull = (number: number, extra: Partial<PullSummary> = {}): PullSummary => ({
  number,
  title: `feat: thing ${number}`,
  url: `https://github.com/josh/fio/pull/${number}`,
  draft: false,
  author: "josh",
  branch: `feat/thing-${number}`,
  checks: "success",
  mergeable: "mergeable",
  review: "none",
  additions: 10,
  deletions: 2,
  labels: [],
  files: [],
  body: "",
  commits: 3,
  head_sha: `sha${number}`,
  updated_at: "2026-10-23T10:00:00Z",
  ...extra,
});

export class FakeGitHub implements GitHub {
  readonly configured = true;
  calls: string[] = [];
  private repos: RepoStatus[];
  private restData: Record<string, unknown>;
  constructor(repos: RepoStatus[] = [], restData: Record<string, unknown> = {}) {
    this.repos = repos;
    this.restData = restData;
  }
  async login() {
    return "josh";
  }
  async dashboard(names: string[]) {
    this.calls.push(`dashboard ${names.join(",")}`);
    return this.repos;
  }
  setRest(path: string, data: unknown) {
    this.restData[path] = data;
  }
  async rest<T>(path: string): Promise<T> {
    this.calls.push(`rest ${path}`);
    if (!(path in this.restData)) throw new Error(`GitHub 404 for ${path}`);
    return this.restData[path] as T;
  }
  posts: { path: string; body: Record<string, unknown> }[] = [];
  requests: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  async request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    this.requests.push({ method, path, body });
    if (method === "PUT" && path.endsWith("/merge")) return { merged: true, sha: "mergesha" } as T;
    return {} as T;
  }
  async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    this.requests.push({ method: "GRAPHQL", path: query.slice(0, 40), body: variables });
    if (query.includes("pullRequest(number"))
      return { repository: { pullRequest: { id: "PR_node" } } } as T;
    return {} as T;
  }
  async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    this.posts.push({ path, body });
    const repo = path.split("/").slice(2, 4).join("/");
    if (path.endsWith("/issues"))
      return { number: 99, html_url: `https://github.com/${repo}/issues/99` } as T;
    if (path.endsWith("/comments"))
      return { html_url: `https://github.com/${repo}/issues/${path.split("/")[5]}#c1` } as T;
    if (path.endsWith("/labels")) return [] as T;
    if (path.includes("/statuses/")) return { id: 1 } as T;
    if (path.endsWith("/pulls"))
      return { number: 100, html_url: `https://github.com/${repo}/pull/100` } as T;
    throw new Error(`no fake for POST ${path}`);
  }
}
