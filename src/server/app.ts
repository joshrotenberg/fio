import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type Attachment, MAX_IMAGE_BYTES } from "../shared/attachments.ts";
import {
  FinishInput,
  JOB_STATUSES,
  type Job,
  JobEventInput,
  JobInput,
  JobResult,
  WorkerClaim,
  WorkerRestart,
} from "../shared/jobs.ts";
import { ResearchStatus, StartResearch } from "../shared/research.ts";
import {
  type ChatEvent,
  ChatRequest,
  messageText,
  ReactionRequest,
  type Status,
} from "../shared/schema.ts";
import { RepoSettings, SETTING_KEYS, type SettingKey } from "../shared/settings.ts";
import type { Action, ActionStore } from "./actions.ts";
import { type ExecutedCall, nativeCallBudget, runCapo } from "./agents/capo.ts";
import type { FinishedJob } from "./agents/profile.ts";
import {
  activeResearchJob,
  addResearchRevision,
  needsConfirmation,
  startResearch,
} from "./agents/research.ts";
import { currentSummary, maybeSummarize } from "./agents/summarize.ts";
import type { Deployment } from "./build.ts";
import { ChangeStore, ChangesCache } from "./changes.ts";
import type { Store } from "./db.ts";
import type { DashboardCache, GitHub } from "./github.ts";
import { monthStart } from "./harness.ts";
import { type HealthCheck, healthChecks } from "./health.ts";
import type { JobStore } from "./jobs.ts";
import { LANE_MODES, type Lanes } from "./lanes.ts";
import { OutputFiles } from "./outputs.ts";
import type { Pause } from "./pause.ts";
import { profileFor } from "./profiles.ts";
import { capoSystem } from "./prompts.ts";
import type { ProviderInfo } from "./providers/index.ts";
import type { Provider } from "./providers/types.ts";
import { Publications } from "./publications.ts";
import type { RECORD_KINDS, RecordStore } from "./records.ts";
import { mentionedRepos, profileBlock, RepoProfiles } from "./repoprofile.ts";
import type { RepoList } from "./repos.ts";
import { ResearchStore } from "./research.ts";
import { gatherSelf, SELF_REVIEW_SYSTEM, selfReviewPrompt } from "./selfreview.ts";
import { RepoSettingsStore } from "./settings.ts";
import type { Sprites } from "./sprites.ts";
import { TagStore } from "./tags.ts";
import {
  actionTools,
  githubTools,
  healthTools,
  jobTools,
  limitResult,
  pauseTools,
  profileTools,
  recordTools,
  researchTools,
  settingsTools,
  startResearchTool,
  type Tool,
  tagTools,
  watchTools,
  writeTools,
} from "./tools.ts";
import { UploadError, UploadFiles } from "./uploads.ts";
import type { Watch } from "./watch.ts";
import { performWrite, writeNote } from "./writes.ts";

export type AppOptions = {
  token: string;
  /** This capo's own base URL, for transports that call back to run a turn's tools. */
  selfUrl?: string;
  distDir?: string;
  capo: Provider;
  providers: ProviderInfo[];
  github: GitHub;
  dashboard: DashboardCache;
  /** The repos fio manages; the dashboard reads the same list. */
  repos: RepoList;
  /** Per-repo rules; the watch loop reads the same store. Built on the store's db when absent. */
  settings?: RepoSettingsStore;
  jobs: JobStore;
  watch: Watch;
  /** Resident lanes (#134); routes answer empty without it. */
  lanes?: Lanes;
  /** Repo profiles (#133); built on the store's database when absent. */
  profiles?: RepoProfiles;
  /** Seeds missing profiles and learns from job reports; profiles stay as written without it. */
  learner?: { seed(repo: string): boolean; observe(job: FinishedJob): boolean };
  /** The global pause; without it fio is never paused. */
  pause?: Pause;
  actions: ActionStore;
  records: RecordStore;
  /** Research documents; built on `records` with a mirror under `outputsDir` when absent. */
  research?: ResearchStore;
  tags?: TagStore;
  outputsDir?: string;
  uploadsDir?: string;
  sprites?: Sprites;
  publications?: Publications;
  /** Estimated tokens of history sent to the capo; the summary covers what falls outside. */
  contextBudget?: number;
  /** Newly dropped messages it takes to summarize again. */
  summarizeEvery?: number;
  /** docs/architecture.md; empty when not found. */
  architecture?: string;
  /** Job kinds workers can run, for the capo's self-knowledge. */
  kinds?: string[];
  /** A running job whose worker is silent for this long goes back to the queue. */
  staleMs?: number;
  /** Called after a merge confirmed from the chat lands, so a merge to fio can queue a deploy. */
  afterMerge?: (merged: { repo: string; number: number; sha: string }) => void;
  /** The commit this capo runs, for the Environment panel and the capo's own prompt. */
  build?: Deployment;
};

function setAuthCookie(c: Context, token: string) {
  setCookie(c, "k", token, {
    maxAge: 31536000,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: c.req.url.startsWith("https:"),
  });
}

/** Estimated tokens of conversation the capo sees each turn when FIO_CONTEXT_BUDGET is unset. */
export const DEFAULT_CONTEXT_BUDGET = 60_000;

/** FIO_CONTEXT_BUDGET as a positive token count, or the default when unset or not a number. */
export function contextBudgetFrom(env: NodeJS.ProcessEnv = process.env): number {
  const n = Math.floor(Number(env.FIO_CONTEXT_BUDGET));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CONTEXT_BUDGET;
}

export function createApp(store: Store, o: AppOptions) {
  const app = new Hono();
  const publications =
    o.publications ??
    new Publications(store.db, o.github, (text) => {
      store.add("assistant", [{ type: "text", text }], { provider: "fio", model: "release" });
    });
  const outputs = new OutputFiles(o.outputsDir);
  const research =
    o.research ??
    new ResearchStore(store.db, o.records, {
      dir: o.outputsDir ? join(o.outputsDir, "research") : undefined,
    });
  const tags = o.tags ?? new TagStore(store.db);
  o.dashboard.observe((dashboard) => tags.mirror(dashboard));
  const profiles = o.profiles ?? new RepoProfiles(store.db, o.records);
  o.dashboard.observe((dashboard) => profiles.observe(dashboard));
  /** A managed repo's profile; one without a seed is queued for it, so first use starts it. */
  const profileOf = (repo: string) => {
    const p = profiles.get(repo);
    if (!profiles.seeded(repo) && o.repos.list().includes(repo)) o.learner?.seed(repo);
    return p;
  };
  const tagged = <T extends { id: string }>(source: string, item: T) => {
    tags.flush();
    return { ...item, tags: tags.itemTags(`${source}:${item.id}`) };
  };
  const uploads = new UploadFiles(o.uploadsDir);
  const changes = new ChangeStore(store.db);
  const changesCache = new ChangesCache(changes, o.github);
  let lastChangeMessage = 0;
  const captureMessages = () => {
    for (const message of store.range(lastChangeMessage, Number.MAX_SAFE_INTEGER)) {
      changes.message(message);
      lastChangeMessage = message.id;
    }
  };
  // Existing conversations and reports participate when the panel is first installed.
  captureMessages();
  for (const row of store.db
    .prepare("SELECT project, result FROM jobs WHERE result IS NOT NULL")
    .all() as {
    project: string;
    result: string;
  }[]) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.result);
    } catch {
      continue;
    }
    const result = JobResult.safeParse(raw);
    if (result.success) changes.report(row.project, result.data);
  }
  // Turns in progress, for a transport that runs this turn's tools natively through the bridge.
  const turns = new Map<
    string,
    {
      tools: Tool[];
      emit: (e: ChatEvent) => void;
      calls: number;
      maxCalls: number;
      executed: ExecutedCall[];
    }
  >();

  const pausedCheck = (): HealthCheck[] => {
    const p = o.pause?.state();
    if (!p?.paused) return [];
    const until = p.until ? `, until ${new Date(p.until).toISOString()}` : ", until resumed";
    return [
      {
        level: "warn",
        check: "pause",
        message: `paused since ${new Date(p.since ?? 0).toISOString()}${until}${p.reason ? `: ${p.reason}` : ""}`,
      },
    ];
  };
  const health = () => [
    ...pausedCheck(),
    ...healthChecks({
      capo: { provider: o.capo.id, model: o.capo.model },
      messages: store.count(),
      watch: o.watch,
      jobs: o.jobs,
      actions: o.actions,
      tickLimitMin: Number(
        process.env.FIO_HEALTH_TICK_MIN ?? 2.5 * Number(process.env.FIO_WATCH_MINUTES ?? 10),
      ),
      queueLimitMin: Number(process.env.FIO_HEALTH_QUEUE_MIN ?? 30),
    }),
  ];
  const settings = o.settings ?? new RepoSettingsStore(store.db, { records: o.records });
  /** From the last dashboard, else GitHub; unknown counts as public, whose defaults ask more. */
  const privateOf = async (repo: string): Promise<boolean> => {
    const d = await o.dashboard.get().catch(() => null);
    const r = d?.repos.find((x) => `${x.owner}/${x.name}`.toLowerCase() === repo.toLowerCase());
    if (r) return r.private;
    return o.github
      .rest<{ private?: boolean }>(`/repos/${repo}`)
      .then((x) => x.private === true)
      .catch(() => false);
  };
  const readTools = [
    ...githubTools(o.github, o.dashboard, { watch: o.watch, jobs: o.jobs }),
    ...jobTools(o.jobs),
    ...watchTools(o.watch, o.dashboard),
    ...settingsTools(settings, privateOf),
    ...recordTools(o.records, research),
    ...researchTools(research),
    ...profileTools(profiles, (repo) => o.learner?.seed(repo) ?? false),
    ...tagTools(tags),
    ...healthTools(health),
    ...(o.pause ? pauseTools(o.pause) : []),
  ];
  const contextBudget = o.contextBudget ?? DEFAULT_CONTEXT_BUDGET;

  // Everything the capo and the person say is searchable later, as are job reports.
  let lastIndexedMessage = 0;
  const indexMessages = () => {
    for (const m of store.range(lastIndexedMessage, Number.MAX_SAFE_INTEGER)) {
      lastIndexedMessage = m.id;
      const text = messageText(m).trim();
      if (!text || o.records.has(`message:${m.id}`)) continue;
      o.records.add(
        { kind: "message", title: `${m.role} message ${m.id}`, text, source: `message:${m.id}` },
        m.created_at,
      );
    }
  };
  o.jobs.events.on(
    "finished",
    (job: Pick<Job, "id" | "kind" | "project" | "status" | "input" | "result">) => {
      if (job.result) changes.report(job.project, job.result);
      // A research job's write-up is its document's next revision.
      try {
        addResearchRevision(research, job);
      } catch (e) {
        console.error(`research revision for job ${job.id} failed:`, e);
      }
      // What the report names (commands, conventions, gotchas) can join the repo's profile.
      if (job.status === "done" || job.status === "failed") o.learner?.observe(job);
      if (job.status !== "done" || !job.result || o.records.has(`job:${job.id}`)) return;
      const text = [
        job.result.done,
        job.result.decisions && `Decisions: ${job.result.decisions}`,
        job.result.next && `Next: ${job.result.next}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      o.records.add({
        kind: "job_report",
        project: job.project,
        title: `${job.kind} on ${job.project}`,
        text,
        source: `job:${job.id}`,
      });
    },
  );
  indexMessages();
  const memoryFor = (text: string) => {
    tags.flush();
    const related = o.records
      .search(text, { limit: 5 })
      .filter((h) => h.kind !== "message" || !text.includes(h.text))
      .map((h) => ({ id: h.id, kind: h.kind, title: h.title, snippet: h.snippet }));
    const byTag = tags
      .search(tags.mentioned(text), 1, 5)
      .filter((h) => h.kind !== "message" && !related.some((r) => `record:${r.id}` === h.key))
      .map((h) => ({
        id: h.key.startsWith("record:") ? h.key.slice(7) : h.key,
        kind: h.kind,
        title: h.title,
        snippet: h.text.slice(0, 600),
      }));
    return {
      summary: store.beforeContext(contextBudget).length
        ? (currentSummary(o.records)?.text ?? null)
        : null,
      related: [...related, ...byTag],
    };
  };
  let summarizing = false;
  const summarizeLater = () => {
    if (summarizing) return;
    summarizing = true;
    maybeSummarize({
      provider: o.capo,
      records: o.records,
      dropped: () => store.beforeContext(contextBudget),
      range: (a, b) => store.range(a, b),
      threshold: o.summarizeEvery,
    })
      .catch((e) => console.error("summarize failed:", e))
      .finally(() => {
        summarizing = false;
      });
  };
  const self = () =>
    gatherSelf({
      architecture: o.architecture ?? "",
      kinds: o.kinds ?? ["shell", "claude-code", "codex", "subagent"],
      jobs: o.jobs,
      watch: o.watch,
    });
  const staleMs = o.staleMs ?? 120_000;

  /**
   * Confirm a proposed write, from its card or from the chat: run it and note the outcome. From
   * the chat the tool result is the record, since a note added mid-turn would land between the
   * tool call and its result.
   */
  const confirmAction = async (id: string, note = true): Promise<Action | undefined> => {
    const a = await o.actions.confirm(id, (action) =>
      performWrite(o.github, action, o.repos, o.jobs, research, settings),
    );
    if (!a) return undefined;
    // The conversation records what happened, so every device sees it.
    if (a.status === "done" || a.status === "failed") {
      if (note)
        store.add("assistant", [{ type: "text", text: writeNote(a) }], {
          provider: "fio",
          model: "action",
        });
      // The dashboard shows the change on its next read.
      if (a.status === "done") void o.dashboard.get(true);
    }
    if (a.status === "done" && a.kind === "merge_pull_request" && a.result?.merged)
      o.afterMerge?.({
        repo: String(a.input.repo),
        number: Number(a.input.number),
        sha: String(a.result.sha ?? ""),
      });
    if (a.status === "done" && a.kind === "retry_job") void o.sprites?.wakeIfNeeded(o.jobs);
    return a;
  };
  let githubIdentity: Status["github"] = {
    configured: o.github.configured,
    login: null,
    scopes: null,
    error: null,
  };
  let identityExpires = 0;
  let identityPending: Promise<void> | undefined;
  const refreshIdentity = () => {
    identityPending ??= (async () => {
      try {
        const identity = o.github.identity
          ? await o.github.identity()
          : { login: await o.github.login(), scopes: null };
        githubIdentity = { configured: o.github.configured, ...identity, error: null };
      } catch (e) {
        githubIdentity = { ...githubIdentity, error: e instanceof Error ? e.message : String(e) };
      } finally {
        identityExpires = Date.now() + 60_000;
        identityPending = undefined;
      }
    })();
    return identityPending;
  };

  // ?k=TOKEN on any URL sets the cookie, so one link signs a device in.
  app.use("*", async (c, next) => {
    const k = c.req.query("k");
    if (o.token && k === o.token) setAuthCookie(c, o.token);
    await next();
  });

  app.post("/api/login", async (c) => {
    const { key } = z
      .object({ key: z.string().default("") })
      .parse(await c.req.json().catch(() => ({})));
    if (o.token && key.trim() !== o.token) return c.json({ error: "wrong key" }, 401);
    setAuthCookie(c, o.token);
    return c.json({ ok: true });
  });

  app.use("/api/*", async (c, next) => {
    if (o.token && c.req.path !== "/api/login") {
      const ok =
        c.req.query("k") === o.token ||
        getCookie(c, "k") === o.token ||
        c.req.header("Authorization") === `Bearer ${o.token}`;
      if (!ok) return c.json({ error: "unauthorized" }, 401);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/api/status", async (c) => {
    if (Date.now() >= identityExpires || c.req.query("refresh") === "1") await refreshIdentity();
    const status: Status = {
      capo: { provider: o.capo.id, model: o.capo.model, tools: o.capo.capabilities.tools },
      providers: o.providers,
      repos: o.repos.list(),
      messages: store.count(),
      context_tokens: store.contextTokens(),
      context_budget: contextBudget,
      summarized: currentSummary(o.records)?.upTo ?? 0,
      turn: live && !live.done ? { id: live.id, started_at: live.started_at } : null,
      records: o.records.count(),
      github: githubIdentity,
      build: o.build ? await o.build.status() : null,
      pause: o.pause?.state() ?? null,
    };
    return c.json(status);
  });

  app.get("/api/messages", (c) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: z.coerce.number().int().optional(),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json({ messages: store.list(q.data) });
  });

  app.post("/api/messages/:id/reaction", async (c) => {
    const id = Number(c.req.param("id"));
    const body = ReactionRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const m = Number.isInteger(id) ? store.react(id, body.data.reaction) : undefined;
    return m ? c.json(m) : c.json({ error: `no message ${c.req.param("id")}` }, 404);
  });

  app.get("/api/repos", async (c) => {
    const dashboard = await o.dashboard.get(c.req.query("refresh") === "1");
    tags.flush();
    return c.json({
      ...dashboard,
      repos: dashboard.repos.map((r) => ({
        ...r,
        issues: r.issues.map((i) => ({
          ...i,
          tags: tags.itemTags(`issue:${r.owner}/${r.name}#${i.number}`),
        })),
        pulls: r.pulls.map((p) => ({
          ...p,
          tags: tags.itemTags(`pr:${r.owner}/${r.name}#${p.number}`),
        })),
      })),
    });
  });

  app.get("/api/tags", (c) => {
    const input = z
      .object({
        tags: z.string().max(2400).default(""),
        expand: z.coerce.number().int().min(0).max(3).default(0),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .safeParse(c.req.query());
    if (!input.success) return c.json({ error: input.error.message }, 400);
    try {
      const selected = input.data.tags.startsWith("[")
        ? z.array(z.string().trim().min(1).max(4096)).max(12).parse(JSON.parse(input.data.tags))
        : input.data.tags
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean);
      return c.json({
        tags: tags.list(),
        selected,
        neighbors: selected.length === 1 ? tags.neighbors(selected[0] as string) : [],
        items: tags.search(selected, input.data.expand, input.data.limit),
        ...tags.status(),
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  // One issue or PR by reference, for the title a link shows on hover. GitHub's issues
  // endpoint answers for PRs too. Answers are kept ten minutes.
  const refCache = new Map<string, { at: number; ref: unknown }>();
  app.get("/api/ref", async (c) => {
    const q = z
      .object({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        number: z.coerce.number().int().positive(),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    const key = `${q.data.repo}#${q.data.number}`;
    const hit = refCache.get(key);
    if (hit && Date.now() - hit.at < 600_000) return c.json(hit.ref);
    try {
      const i = await o.github.rest<{
        title: string;
        state: string;
        html_url: string;
        pull_request?: { merged_at: string | null };
      }>(`/repos/${q.data.repo}/issues/${q.data.number}`);
      const ref = {
        repo: q.data.repo,
        number: q.data.number,
        title: i.title,
        kind: i.pull_request ? "pr" : "issue",
        state: i.pull_request?.merged_at ? "merged" : i.state,
        url: i.html_url,
      };
      refCache.set(key, { at: Date.now(), ref });
      return c.json(ref);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 404);
    }
  });

  app.get("/api/changes", async (c) => {
    captureMessages();
    const snapshot = await o.dashboard.get(c.req.query("refresh") === "1");
    for (const repo of snapshot.repos)
      for (const p of repo.pulls)
        if (p.release)
          changes.track(`${repo.owner}/${repo.name}`, "pull", String(p.number), "human");
    const result = await changesCache.get(c.req.query("refresh") === "1");
    await Promise.allSettled(
      result.changes
        .filter((c) => c.state === "merged" && c.release)
        .map((c) => publications.track(c.repo, c.number as number, c.release)),
    );
    return c.json(result);
  });

  app.get("/api/outputs", async (c) => {
    try {
      return c.json({ outputs: await outputs.list(), error: null });
    } catch (e) {
      return c.json({ outputs: [], error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/outputs/download", async (c) => {
    const path = c.req.query("path") ?? "";
    const content = await outputs.read(path);
    if (content === null) return c.json({ error: "not found" }, 404);
    c.header("Content-Type", "application/octet-stream");
    c.header(
      "Content-Disposition",
      `attachment; filename="output"; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1) ?? "output").replace(/'/g, "%27")}`,
    );
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(new Uint8Array(content));
  });

  app.post("/api/uploads", bodyLimit({ maxSize: MAX_IMAGE_BYTES + 64 * 1024 }), async (c) => {
    try {
      const form = await c.req.formData();
      const files = form.getAll("file");
      if (files.length !== 1 || !(files[0] instanceof File))
        return c.json({ error: "Choose one file to upload." }, 400);
      return c.json({ attachment: await uploads.save(files[0]) }, 201);
    } catch (e) {
      if (e instanceof UploadError || e instanceof TypeError)
        return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  app.get("/api/uploads/:id", async (c) => {
    const file = await uploads.read(c.req.param("id"));
    if (!file) return c.json({ error: "not found" }, 404);
    c.header("Content-Type", file.attachment.media_type);
    c.header("X-Content-Type-Options", "nosniff");
    const disposition = file.attachment.type === "image" ? "inline" : "attachment";
    c.header(
      "Content-Disposition",
      `${disposition}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.attachment.name).replace(/'/g, "%27")}`,
    );
    return c.body(new Uint8Array(file.content));
  });

  // One turn of the conversation. Events: user, text, tool_call, tool_result, assistant, error.
  // The one turn in progress. It runs on its own: a client that disconnects (a phone that
  // locks, a tab in the background) only stops listening, and any client can attach again and
  // receive every event of the turn from the start. Only POST /api/chat/stop cancels it.
  type Live = {
    id: string;
    started_at: number;
    events: ChatEvent[];
    listeners: Set<() => void>;
    done: boolean;
    abort: AbortController;
  };
  let live: Live | null = null;

  const startTurn = (input: z.infer<typeof ChatRequest>, attachments: Attachment[]): Live => {
    const t: Live = {
      id: randomUUID(),
      started_at: Date.now(),
      events: [],
      listeners: new Set(),
      done: false,
      abort: new AbortController(),
    };
    live = t;
    const emit = (e: ChatEvent) => {
      t.events.push(e);
      for (const wake of t.listeners) wake();
    };
    // Cards proposed in this turn wait for the person's next message to be confirmed.
    const proposed = new Set<string>();
    const onProposal = (id: string) => {
      proposed.add(id);
      const a = o.actions.get(id);
      if (a)
        emit({
          type: "proposal",
          id: a.id,
          kind: a.kind,
          summary: a.summary,
          input: a.input,
          tags: tagged("action", a).tags,
        });
    };
    const tools = [
      ...readTools,
      ...writeTools(o.actions, o.github, o.repos, o.jobs, onProposal, settings),
      startResearchTool(research, o.jobs, o.actions, onProposal),
      ...actionTools(o.actions, (id) => confirmAction(id, false), proposed),
    ];
    const maxCalls = nativeCallBudget();
    const executed: ExecutedCall[] = [];
    turns.set(t.id, { tools, emit, calls: 0, maxCalls, executed });
    void (async () => {
      try {
        await runCapo(
          {
            provider: o.capo,
            uploads,
            attachments,
            tools,
            bridge: o.selfUrl
              ? { url: `${o.selfUrl}/api/turns/${t.id}`, token: o.token }
              : undefined,
            maxNativeCalls: maxCalls,
            executed,
            store,
            contextBudget,
            system: async (text) =>
              capoSystem({
                repos: o.repos.list(),
                dashboard: await o.dashboard.get(),
                tools: o.capo.capabilities.tools,
                // With the running build, so the capo can say what is deployed.
                self: o.build ? { ...self(), build: await o.build.status() } : self(),
                memory: memoryFor(text),
                profiles: mentionedRepos(text, o.repos.list()).flatMap((r) => {
                  const p = profileOf(r);
                  return p ? [profileBlock(p)] : [];
                }),
              }),
          },
          input,
          emit,
          t.abort.signal,
        );
      } catch (e) {
        if (!t.abort.signal.aborted)
          emit({ type: "error", error: e instanceof Error ? e.message : String(e) });
      }
      turns.delete(t.id);
      t.done = true;
      for (const wake of t.listeners) wake();
      if (live === t) live = null;
      captureMessages();
      indexMessages();
      if (!o.summarizeEvery || o.summarizeEvery > 0) summarizeLater();
    })();
    return t;
  };

  /** Send a turn's events from the first one, then live ones, until it is done or the client goes. */
  const follow = (c: Context, t: Live) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      let wake: (() => void) | null = null;
      const poke = () => wake?.();
      t.listeners.add(poke);
      stream.onAbort(() => {
        closed = true;
        poke();
      });
      // A comment-free ping now and then keeps proxies and phones from calling the stream idle.
      const ping = setInterval(
        () => void stream.writeSSE({ event: "ping", data: "" }).catch(() => {}),
        15_000,
      );
      let i = 0;
      try {
        while (!closed) {
          while (i < t.events.length && !closed) {
            const e = t.events[i++] as ChatEvent;
            await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
          }
          if (t.done || closed) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        if (!closed) await stream.writeSSE({ event: "done", data: "" });
      } catch {
        // The client went away mid-write; the turn carries on without it.
      } finally {
        clearInterval(ping);
        t.listeners.delete(poke);
      }
    });

  app.post("/api/chat", async (c) => {
    const body = ChatRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    if (body.data.reply_to && !store.get(body.data.reply_to))
      return c.json({ error: `no message ${body.data.reply_to} to reply to` }, 400);
    let attachments: Attachment[];
    try {
      attachments = await Promise.all(
        (body.data.attachments ?? []).map((id) => uploads.resolve(id)),
      );
    } catch (e) {
      if (e instanceof UploadError) return c.json({ error: e.message }, 400);
      throw e;
    }
    if (live && !live.done) {
      return c.json({ error: "A reply is still being written.", turn_id: live.id }, 409);
    }
    return follow(c, startTurn(body.data, attachments));
  });

  // Attach to the turn in progress, from its first event; 204 when there is none.
  app.get("/api/chat/stream", (c) => (live ? follow(c, live) : c.body(null, 204)));

  app.post("/api/chat/stop", (c) => {
    const t = live;
    if (!t || t.done) return c.json({ stopped: false });
    t.abort.abort();
    return c.json({ stopped: true, turn_id: t.id });
  });

  // --- jobs: the queue the capo brokers and workers drain ---

  app.get("/api/jobs", (c) => {
    const q = z
      .object({
        status: z.enum(JOB_STATUSES).optional(),
        project: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json({
      jobs: o.jobs.list(q.data).map((j) => tagged("job", j)),
      open_attention: o.jobs.openAttention().map((j) => tagged("job", j)),
      workers: o.jobs.workers(),
      live: o.jobs.liveWorkers().map((w) => w.id),
      sprites: o.sprites?.list() ?? [],
      usage: o.jobs.harnessUsage(monthStart()),
      harnesses: o.jobs.availableHarnesses(),
    });
  });

  app.post("/api/jobs", async (c) => {
    const body = JobInput.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const job = o.jobs.enqueue(body.data);
    void o.sprites?.wakeIfNeeded(o.jobs);
    return c.json(job, 201);
  });

  app.get("/api/jobs/:id", (c) => {
    const job = o.jobs.get(c.req.param("id"));
    if (!job) return c.json({ error: "not found" }, 404);
    const after = Number(c.req.query("after") ?? 0);
    return c.json({ job, events: o.jobs.eventsOf(job.id, after) });
  });

  app.post("/api/jobs/:id/cancel", (c) => {
    const job = o.jobs.cancel(c.req.param("id"));
    return job ? c.json(job) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/jobs/:id/answer", async (c) => {
    const body = z
      .object({ item: z.string(), answer: z.string() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const job = o.jobs.answer(c.req.param("id"), body.data.item, body.data.answer);
    return job ? c.json(job) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/jobs/:id/events", async (c) => {
    const body = z
      .object({ events: z.array(JobEventInput).max(500) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    if (!o.jobs.get(id)) return c.json({ error: "not found" }, 404);
    return c.json({ added: o.jobs.addEvents(id, body.data.events) });
  });

  app.post("/api/jobs/:id/finish", async (c) => {
    const body = FinishInput.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    try {
      return c.json(o.jobs.finish(c.req.param("id"), body.data));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
  });

  // A worker that updated itself records the restart as a finished job, for the Jobs panel.
  app.post("/api/workers/:id/restart", async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (
      z
        .object({ request: z.literal(true) })
        .strict()
        .safeParse(raw).success
    ) {
      try {
        o.jobs.requestRestart(c.req.param("id"));
        return c.json({ requested: true }, 202);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
      }
    }
    const body = WorkerRestart.safeParse(raw);
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    const { project, from, to, error } = body.data;
    const place = o.jobs.workers().find((w) => w.id === id)?.place ?? "local";
    const short = (s: string) => s.slice(0, 7);
    const job = o.jobs.record(
      { project, kind: "restart", input: { from, to }, needs: {} },
      { id, place },
      error
        ? { error: `update from ${short(from)} to ${short(to)} failed: ${error}` }
        : {
            result: {
              done:
                from === to
                  ? `Worker ${id} restarting at ${short(to)} by request.`
                  : `Worker ${id} updated from ${short(from)} to ${short(to)} and restarted.`,
              next: "",
              blockers: "",
              decisions: "",
              snippet: `${short(from)}..${short(to)}`,
              attention: [],
              artifacts: { commits: [to], prs: [], files: [] },
            },
          },
    );
    return c.json(job, 201);
  });

  // --- the global pause (#150) ---

  app.get("/api/pause", (c) =>
    c.json({ ...(o.pause?.state() ?? { paused: false }), history: o.pause?.history() ?? [] }),
  );

  app.post("/api/pause", async (c) => {
    if (!o.pause) return c.json({ error: "pause is not configured" }, 404);
    const body = z
      .object({
        hours: z.number().positive().max(168).optional(),
        until: z.number().int().positive().optional(),
        reason: z.string().max(200).default(""),
        by: z.string().max(50).default("api"),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const until =
      body.data.until ?? (body.data.hours ? Date.now() + body.data.hours * 3_600_000 : null);
    try {
      return c.json(o.pause.pause({ until, reason: body.data.reason, by: body.data.by }));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  app.post("/api/resume", async (c) => {
    if (!o.pause) return c.json({ error: "pause is not configured" }, 404);
    const body = z
      .object({ by: z.string().max(50).default("api") })
      .safeParse(await c.req.json().catch(() => ({})));
    return c.json(o.pause.resume(body.success ? body.data.by : "api"));
  });

  // --- lanes: resident sessions per repo (#134) ---

  app.get("/api/lanes", (c) => c.json({ lanes: o.lanes?.list() ?? [] }));

  app.put("/api/lanes", async (c) => {
    if (!o.lanes) return c.json({ error: "lanes are not configured" }, 404);
    const body = z
      .object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), mode: z.enum(LANE_MODES) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    return c.json(o.lanes.set(body.data.repo, body.data.mode));
  });

  app.get("/api/lanes/report", (c) => {
    if (!o.lanes) return c.json({ error: "lanes are not configured" }, 404);
    const q = z
      .object({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        days: z.coerce.number().int().min(1).max(90).default(7),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json(o.lanes.report(q.data.repo, Date.now(), q.data.days));
  });

  // --- repo profiles (#133): read by lanes and the capo, written by lanes, the learner, a person ---
  app.get("/api/profiles", (c) => c.json({ profiles: profiles.list() }));

  app.get("/api/profiles/:owner/:name", (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const profile = profileOf(repo);
    return profile
      ? c.json({ ...profile, revisions: profiles.revisions(repo) })
      : c.json({ error: "no profile" }, 404);
  });

  // A write with source "hand" is a person's edit: its lines are kept when learned ones arrive.
  app.put("/api/profiles/:owner/:name", async (c) => {
    const body = z
      .object({
        text: z.string().trim().min(1).max(20_000),
        source: z.string().max(200).default("hand"),
        job_id: z.string().max(64).optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    return c.json(
      profiles.write(repo, body.data.text, {
        source: body.data.source,
        job_id: body.data.job_id,
        hand: body.data.source === "hand",
      }),
    );
  });

  app.get("/api/workers", (c) =>
    c.json({
      workers: o.jobs.workerViews(),
      live: o.jobs.liveWorkers().map((w) => w.id),
      sprites: o.sprites?.list() ?? [],
    }),
  );

  // --- turn tools: what the MCP bridge calls on behalf of claude -p ---

  app.get("/api/turns/:id/tools", (c) => {
    const t = turns.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such turn" }, 404);
    return c.json(t.tools.map((x) => x.spec));
  });

  app.post("/api/turns/:id/tools/:name", async (c) => {
    const t = turns.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such turn" }, 404);
    const tool = t.tools.find((x) => x.spec.name === c.req.param("name"));
    if (!tool) return c.json({ error: `no tool ${c.req.param("name")}` }, 404);
    const body = z
      .object({ input: z.record(z.string(), z.unknown()).default({}) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    // Reserve the call before it runs, so a call past the budget has no side effects.
    if (++t.calls > t.maxCalls)
      return c.json({
        content: "tool-call budget for this turn is used up; answer with what you have",
        is_error: true,
      });
    // The ledger entry exists before the call runs, so the capo can wait for it and record it
    // even if the stream has already ended.
    const entry: ExecutedCall = {
      name: tool.spec.name,
      input: body.data.input,
      content: "",
      is_error: false,
    };
    t.executed.push(entry);
    entry.pending = (async () => {
      try {
        entry.content = limitResult(await tool.run(body.data.input));
      } catch (e) {
        entry.content = e instanceof Error ? e.message : String(e);
        entry.is_error = true;
      }
    })();
    await entry.pending;
    entry.pending = undefined;
    const { content, is_error } = entry;
    return c.json({ content, is_error });
  });

  // --- actions: writes the capo proposed, waiting for the person ---

  app.get("/api/actions", (c) =>
    c.json({
      actions: o.actions.list().map((a) => tagged("action", a)),
      open: o.actions.open(Date.now() - 24 * 3600_000).map((a) => tagged("action", a)),
    }),
  );

  // --- records: notes, research, summaries, reports, messages; one index ---

  app.get("/api/records", (c) => {
    const q = c.req.query("q") ?? "";
    const kind = c.req.query("kind") as (typeof RECORD_KINDS)[number] | undefined;
    const limit = Math.min(Number(c.req.query("limit") ?? 20), 100);
    const hits = q
      ? o.records.search(q, { kind, limit })
      : o.records
          .list({ kind, limit })
          .map((r) => ({ ...r, snippet: r.text.slice(0, 160), rank: 0 }));
    return c.json({ records: hits, total: o.records.count(), summary: currentSummary(o.records) });
  });

  app.get("/api/records/:id", (c) => {
    const r = o.records.get(c.req.param("id"));
    return r ? c.json(r) : c.json({ error: "not found" }, 404);
  });

  // --- research: one document per question, with revisions ---

  app.get("/api/research", (c) => {
    const status = ResearchStatus.safeParse(c.req.query("status"));
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    return c.json({
      research: research.list({
        status: status.success ? status.data : undefined,
        project: c.req.query("project") || undefined,
        q: c.req.query("q") || undefined,
        limit,
      }),
    });
  });

  app.get("/api/research/:name", (c) => {
    const name = c.req.param("name");
    const d = research.get(name);
    const job = d ? activeResearchJob(o.jobs, name) : undefined;
    return d
      ? c.json({
          ...d,
          revisions: research.revisions(name),
          job: job ? { id: job.id, status: job.status, mode: job.input.mode ?? null } : null,
        })
      : c.json({ error: "not found" }, 404);
  });

  // A follow-up from the document view, or its question run again when the text is empty.
  // It starts what start_research starts at once; anything that needs the person's
  // confirmation (a prototype, a bigger budget) is refused with the reason, for the chat.
  app.post("/api/research/:name/follow-up", async (c) => {
    const name = c.req.param("name");
    if (!research.get(name)) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = StartResearch.safeParse({
      name,
      follow_up:
        typeof body.follow_up === "string" && body.follow_up.trim() ? body.follow_up : undefined,
      mode: body.mode,
      repo: body.repo || undefined,
    });
    if (!parsed.success)
      return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
    const why = needsConfirmation(parsed.data);
    if (why) return c.json({ error: `${why}; ask for it in the chat` }, 409);
    try {
      const { job } = startResearch({ research, jobs: o.jobs }, parsed.data);
      return c.json({ job: job.id, kind: job.kind, status: job.status });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
  });

  // A self review: a subagent reads what fio is, what failed, and what is open, and suggests issues.
  app.post("/api/self-review", async (c) => {
    const d = await o.dashboard.get();
    const fio = d.repos.find((r) => `${r.owner}/${r.name}`.endsWith("/fio"));
    const job = o.jobs.enqueue({
      project: fio ? `${fio.owner}/${fio.name}` : "fio",
      kind: "subagent",
      input: {
        system: SELF_REVIEW_SYSTEM,
        prompt: selfReviewPrompt(self(), fio?.issues ?? []),
        profile: profileFor("self_review"),
      },
      needs: {},
    });
    return c.json(job, 201);
  });

  app.post("/api/actions/:id/confirm", async (c) => {
    const before = o.actions.get(c.req.param("id"));
    if (!before) return c.json({ error: "not found" }, 404);
    if (before.status !== "proposed") return c.json(before);
    const a = await confirmAction(before.id);
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/actions/:id/dismiss", (c) => {
    const a = o.actions.dismiss(c.req.param("id"));
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });

  // A failed write proposed again, to confirm once more.
  app.post("/api/actions/:id/retry", (c) => {
    const a = o.actions.retry(c.req.param("id"));
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });

  // --- watch: repo state in, jobs and proposals out ---

  const watchView = () => ({
    last: o.watch.last
      ? {
          at: o.watch.last.at,
          error: o.watch.last.error,
          candidates: o.watch.last.candidates.map((c) => ({
            repo: `${c.repo.owner}/${c.repo.name}`,
            action: c.action,
            number: c.number,
            title: c.title,
            ...c.decision,
          })),
        }
      : null,
    work: o.watch.list().map((w) => tagged("work", w)),
    sweep: o.watch.lastSweep,
    settings_changes: settings.changes(10),
  });

  // The dashboard polls this; a read also sweeps stale Needs you items, at most once a minute.
  app.get("/api/watch", (c) => {
    o.watch.sweepSoon();
    return c.json(watchView());
  });

  // ?dry=1 looks without queuing or proposing anything.
  app.post("/api/watch", async (c) => {
    const d = await o.dashboard.get(c.req.query("refresh") === "1");
    const touched = c.req.query("dry") === "1" ? [] : await o.watch.tick(d, Date.now(), "request");
    if (c.req.query("dry") === "1") o.watch.preview(d);
    return c.json({ touched, ...watchView() });
  });

  app.post("/api/work/dependencies/approve", async (c) => {
    const body = z
      .object({ ids: z.array(z.string().min(1)).min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected dependency proposal ids" }, 400);
    try {
      return c.json({ work: await o.watch.approveDependencies(body.data.ids) });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  // --- per-repo rules: read and changed from the settings page, saved at once ---

  const repoName = (c: Context) => {
    const full = `${c.req.param("owner")}/${c.req.param("name")}`;
    return o.repos.list().find((r) => r.toLowerCase() === full.toLowerCase());
  };

  app.get("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    return c.json(settings.view(repo, await privateOf(repo)));
  });

  // {key, value}; a null value resets that key to the default.
  app.put("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    const body = z
      .object({
        key: z.enum(SETTING_KEYS as [SettingKey, ...SettingKey[]]),
        value: z.union([z.string(), z.number(), z.null()]),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const { key, value } = body.data;
    if (value !== null && !RepoSettings.shape[key].safeParse(value).success)
      return c.json({ error: `invalid value for ${key}` }, 400);
    const isPrivate = await privateOf(repo);
    settings.set(repo, key, value as never, { private: isPrivate, by: "page" });
    return c.json(settings.view(repo, isPrivate));
  });

  app.delete("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    settings.reset(repo, "page");
    return c.json(settings.view(repo, await privateOf(repo)));
  });

  app.post("/api/work/:id/approve", async (c) => {
    const w = await o.watch.approve(c.req.param("id"));
    return w ? c.json(w) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/work/:id/dismiss", (c) => {
    const w = o.watch.dismiss(c.req.param("id"));
    return w ? c.json(w) : c.json({ error: "not found" }, 404);
  });

  /**
   * An agent job's prompt with its repo's profile ahead of the task, so the worker puts it after
   * the work-style rules. Added at claim, so a retry reads the profile as it is then.
   */
  const withProfile = (job: Job): Job => {
    const { repo, prompt } = job.input as { repo?: unknown; prompt?: unknown };
    if (!(job.kind === "claude-code" || job.kind === "codex")) return job;
    if (typeof repo !== "string" || typeof prompt !== "string") return job;
    const p = profileOf(repo);
    if (!p) return job;
    o.jobs.addEvents(job.id, [
      { type: "status", text: `repo profile revision ${p.revision} included`, data: {} },
    ]);
    return { ...job, input: { ...job.input, prompt: `${profileBlock(p)}\n\n${prompt}` } };
  };

  // A worker asks for work and waits. The open request is also its heartbeat, and later
  // what keeps a Sprite capo awake.
  app.post("/api/workers/:id/claim", async (c) => {
    const body = WorkerClaim.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    o.jobs.requeueStale(staleMs);
    const first = o.jobs.claim(id, body.data);
    if (first) return c.json({ job: withProfile(first) });
    if (o.jobs.restartRequested(id) !== null) return c.json({ job: null, restart: true });
    const job = await new Promise<Job | undefined>((resolve) => {
      const timer = setTimeout(() => {
        o.jobs.events.off("job", retry);
        resolve(undefined);
      }, body.data.wait_ms);
      const retry = () => {
        const j = o.jobs.claim(id, body.data);
        if (j || o.jobs.restartRequested(id) !== null) {
          clearTimeout(timer);
          o.jobs.events.off("job", retry);
          resolve(j);
        }
      };
      o.jobs.events.on("job", retry);
    });
    return c.json({
      job: job ? withProfile(job) : null,
      restart: o.jobs.restartRequested(id) !== null,
    });
  });

  if (o.distDir) {
    app.use("*", serveStatic({ root: o.distDir }));
    app.get("*", serveStatic({ root: o.distDir, path: "index.html" }));
  }
  return app;
}
