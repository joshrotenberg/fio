import type { Attachment } from "../../shared/attachments.ts";
import type { Changes } from "../../shared/changes.ts";
import type { Dependency } from "../../shared/dependencies.ts";
import type { Job, JobEvent, WorkerInfo, WorkersView } from "../../shared/jobs.ts";
import type { Outputs } from "../../shared/outputs.ts";
import type { ProposalContext } from "../../shared/proposals.ts";
import type { Release } from "../../shared/releases.ts";
import type {
  ResearchDocument,
  ResearchMode,
  ResearchRevision,
  ResearchStatus,
} from "../../shared/research.ts";
import type {
  ChatEvent,
  ChatRequest,
  Dashboard,
  Message,
  PauseInfo,
  Reaction,
  Status,
} from "../../shared/schema.ts";
import type { RepoSettingsView, SettingChange, SettingKey } from "../../shared/settings.ts";
import type { TagView } from "../../shared/tags.ts";

export class AuthError extends Error {}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (res.status === 401) throw new AuthError("unauthorized");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export type WatchView = {
  /** The last stale sweep of Needs you: items retired because their target closed or merged. */
  sweep?: {
    at: number;
    retired: { kind: "attention" | "write"; id: string; target: string; outcome: string }[];
  } | null;
  last: {
    at: number;
    error: string | null;
    candidates: {
      repo: string;
      action: string;
      number: number;
      title: string;
      verdict: string;
      rule: string;
      reason: string;
    }[];
  } | null;
  work: {
    tags?: string[];
    id: string;
    repo: string;
    action: string;
    number: number;
    title: string;
    url: string;
    verdict: string;
    rule: string;
    reason: string;
    status: string;
    job_id: string | null;
    dependency?: Dependency;
    release?: Release;
    release_check?: string;
    context?: ProposalContext;
    /** Why the last attempt did not land, with GitHub's status and message. */
    error: string | null;
    /** Which pass recorded it: "timer", "request", "chat", or "after job <id>". */
    pass?: string;
    updated_at: number;
  }[];
  /** Recent changes to repo settings, newest first. */
  settings_changes?: SettingChange[];
};

/** A research document with every revision and the job working on it, if any. */
export type ResearchView = Omit<ResearchDocument, "revisions"> & {
  revisions: ResearchRevision[];
  job: { id: string; status: string; mode: string | null } | null;
};

/** A write the capo proposed or performed (pending actions), as the server returns it. */
export type ActionView = {
  tags?: string[];
  id: string;
  kind: string;
  summary: string;
  input: Record<string, unknown>;
  status: string;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: number;
  resolved_at: number | null;
};

export type JobsView = {
  jobs: Job[];
  /** Jobs with unanswered attention items, whatever their age. */
  open_attention?: Job[];
  workers: WorkerInfo[];
  live: string[];
  sprites: { name: string; last_wake: number | null; last_error: string | null }[];
  usage: Record<string, number>;
  harnesses: string[];
};

export type RecordHit = {
  id: string;
  kind: string;
  project: string;
  title: string;
  text: string;
  tags: string[];
  updated_at: number;
  snippet: string;
};

/** One issue or PR, for the title a reference link shows on hover. */
export type RefInfo = {
  repo: string;
  number: number;
  title: string;
  kind: "pr" | "issue";
  state: string;
  url: string;
};

export const api = {
  tags: (tags: string[] = [], expand = 0) =>
    req<TagView>(`/api/tags?tags=${encodeURIComponent(JSON.stringify(tags))}&expand=${expand}`),
  upload: (file: File) => {
    const body = new FormData();
    body.append("file", file);
    return req<{ attachment: Attachment }>("/api/uploads", { method: "POST", body });
  },
  login: async (key: string) => (await fetch("/api/login", json("POST", { key }))).ok,
  status: (refresh = false) => req<Status>(`/api/status${refresh ? "?refresh=1" : ""}`),
  outputs: () => req<Outputs>("/api/outputs"),
  messages: (before?: number) =>
    req<{ messages: Message[] }>(`/api/messages?limit=200${before ? `&before=${before}` : ""}`),
  react: (id: number, reaction: Reaction | null) =>
    req<Message>(`/api/messages/${id}/reaction`, json("POST", { reaction })),
  repos: (refresh = false) => req<Dashboard>(`/api/repos${refresh ? "?refresh=1" : ""}`),
  ref: (repo: string, number: number) =>
    req<RefInfo>(`/api/ref?repo=${encodeURIComponent(repo)}&number=${number}`),
  changes: (refresh = false) => req<Changes>(`/api/changes${refresh ? "?refresh=1" : ""}`),
  jobs: () =>
    req<{
      jobs: Job[];
      open_attention: Job[];
      workers: WorkerInfo[];
      live: string[];
      sprites: { name: string; last_wake: number | null; last_error: string | null }[];
      usage: Record<string, number>;
      harnesses: string[];
    }>("/api/jobs?limit=30"),
  workers: () => req<WorkersView>("/api/workers"),
  restartWorker: (id: string) =>
    req<{ requested: boolean }>(
      `/api/workers/${encodeURIComponent(id)}/restart`,
      json("POST", { request: true }),
    ),
  job: (id: string) => req<{ job: Job; events: JobEvent[] }>(`/api/jobs/${id}`),
  answer: (id: string, item: string, answer: string) =>
    req<Job>(`/api/jobs/${id}/answer`, json("POST", { item, answer })),
  watch: () => req<WatchView>("/api/watch"),
  records: (q = "", kind?: string) =>
    req<{ records: RecordHit[]; total: number }>(
      `/api/records?limit=20${q ? `&q=${encodeURIComponent(q)}` : ""}${kind ? `&kind=${kind}` : ""}`,
    ),
  research: (o: { q?: string; status?: ResearchStatus; project?: string } = {}) =>
    req<{ research: ResearchDocument[] }>(
      `/api/research?limit=50${o.q ? `&q=${encodeURIComponent(o.q)}` : ""}${o.status ? `&status=${o.status}` : ""}${o.project ? `&project=${encodeURIComponent(o.project)}` : ""}`,
    ),
  researchDocument: (name: string) =>
    req<ResearchView>(`/api/research/${encodeURIComponent(name)}`),
  researchFollowUp: (name: string, o: { follow_up: string; mode: ResearchMode; repo?: string }) =>
    req<{ job: string; kind: string; status: string }>(
      `/api/research/${encodeURIComponent(name)}/follow-up`,
      json("POST", o),
    ),
  actions: () =>
    req<{
      actions: ActionView[];
      open: ActionView[];
    }>("/api/actions"),
  action: (id: string, what: "confirm" | "dismiss" | "retry") =>
    req<{
      id: string;
      status: string;
      result: Record<string, unknown> | null;
      error: string | null;
    }>(`/api/actions/${id}/${what}`, { method: "POST" }),
  mergeDependencies: (ids: string[]) =>
    req<{ work: WatchView["work"] }>("/api/work/dependencies/approve", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  work: (id: string, what: "approve" | "dismiss") =>
    req<unknown>(`/api/work/${id}/${what}`, { method: "POST" }),
  repoSettings: (repo: string) => req<RepoSettingsView>(`/api/repos/${repo}/settings`),
  setRepoSetting: (repo: string, key: SettingKey, value: string | number | null) =>
    req<RepoSettingsView>(`/api/repos/${repo}/settings`, json("PUT", { key, value })),
  resetRepoSettings: (repo: string) =>
    req<RepoSettingsView>(`/api/repos/${repo}/settings`, { method: "DELETE" }),
  pause: (o: { hours?: number; reason?: string } = {}) =>
    req<PauseInfo>("/api/pause", {
      method: "POST",
      body: JSON.stringify({ ...o, by: "dashboard" }),
    }),
  resume: () =>
    req<PauseInfo>("/api/resume", { method: "POST", body: JSON.stringify({ by: "dashboard" }) }),
};

/** Send one message, optionally a reply, and receive the turn's events until done. */
/** The chat already has a turn in progress; attach to it instead of starting another. */
export class TurnRunning extends Error {}

/** A non-HTTP failure: the connection dropped (a phone locking, a tab in the background). */
export class Dropped extends Error {}

async function readEvents(res: Response, onEvent: (e: ChatEvent) => void): Promise<void> {
  if (!res.body) throw new Dropped("no response body");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    let chunk: ReadableStreamReadResult<string>;
    try {
      chunk = await reader.read();
    } catch (e) {
      throw new Dropped(e instanceof Error ? e.message : String(e));
    }
    if (chunk.done) throw new Dropped("the stream ended before the turn did");
    buf += chunk.value;
    let i = buf.indexOf("\n\n");
    while (i >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "";
      if (event === "done") return;
      if (event && event !== "ping" && data) onEvent(JSON.parse(data) as ChatEvent);
      i = buf.indexOf("\n\n");
    }
  }
}

async function open(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, { credentials: "same-origin", ...init });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new Dropped(e instanceof Error ? e.message : String(e));
  }
}

/** Start a turn and receive its events until it is done. */
export async function streamChat(
  input: ChatRequest,
  onEvent: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await open("/api/chat", { ...json("POST", input), signal });
  if (res.status === 401) throw new AuthError("unauthorized");
  if (res.status === 409) throw new TurnRunning("A reply is still being written.");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  await readEvents(res, onEvent);
}

/**
 * Attach to the turn in progress and receive all of its events from the first. Resolves
 * false when there is no turn running.
 */
export async function attachChat(
  onEvent: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await open("/api/chat/stream", { signal });
  if (res.status === 401) throw new AuthError("unauthorized");
  if (res.status === 204) return false;
  if (!res.ok) throw new Dropped(`HTTP ${res.status}`);
  await readEvents(res, onEvent);
  return true;
}

export const stopChat = () =>
  fetch("/api/chat/stop", { method: "POST", credentials: "same-origin" });
