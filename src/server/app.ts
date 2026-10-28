import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { type Job, JobResult } from "../shared/jobs.ts";
import { messageText } from "../shared/schema.ts";
import type { Action, ActionStore } from "./actions.ts";
import type { FinishedJob } from "./agents/profile.ts";
import { addResearchRevision } from "./agents/research.ts";
import type { Deployment } from "./build.ts";
import { ChangeStore, ChangesCache } from "./changes.ts";
import type { Store } from "./db.ts";
import type { DashboardCache, GitHub } from "./github.ts";
import { type HealthCheck, healthChecks } from "./health.ts";
import type { JobStore } from "./jobs.ts";
import type { Lanes } from "./lanes.ts";
import { OutputFiles } from "./outputs.ts";
import type { Pause } from "./pause.ts";
import type { ProviderInfo } from "./providers/index.ts";
import type { Provider } from "./providers/types.ts";
import { Publications } from "./publications.ts";
import type { RecordStore } from "./records.ts";
import { RepoProfiles } from "./repoprofile.ts";
import type { RepoList } from "./repos.ts";
import { ResearchStore } from "./research.ts";
import { actionRoutes } from "./routes/actions.ts";
import { chatRoutes } from "./routes/chat.ts";
import { connectorRoutes } from "./routes/connectors.ts";
import type { AppContext } from "./routes/context.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { laneRoutes } from "./routes/lanes.ts";
import { pauseRoutes } from "./routes/pause.ts";
import { recordRoutes } from "./routes/records.ts";
import { repoRoutes } from "./routes/repos.ts";
import { researchRoutes } from "./routes/research.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { watchRoutes } from "./routes/watch.ts";
import { gatherSelf } from "./selfreview.ts";
import { RepoSettingsStore } from "./settings.ts";
import type { Sprites } from "./sprites.ts";
import { TagStore } from "./tags.ts";
import {
  githubTools,
  healthTools,
  jobTools,
  pauseTools,
  profileTools,
  recordTools,
  researchTools,
  settingsTools,
  tagTools,
  watchTools,
} from "./tools.ts";
import { UploadFiles } from "./uploads.ts";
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

  const ctx: AppContext = {
    store,
    o,
    research,
    tags,
    profiles,
    profileOf,
    tagged,
    uploads,
    changes,
    changesCache,
    publications,
    outputs,
    captureMessages,
    indexMessages,
    health,
    settings,
    privateOf,
    readTools,
    contextBudget,
    self,
    staleMs,
    confirmAction,
  };
  // HTTP routes by area; each module registers its own. Order within an area matters where
  // paths overlap, and the modules keep it.
  const chat = chatRoutes(app, ctx);
  connectorRoutes(app, ctx, chat.turn);
  repoRoutes(app, ctx);
  recordRoutes(app, ctx);
  researchRoutes(app, ctx);
  jobRoutes(app, ctx);
  pauseRoutes(app, ctx);
  laneRoutes(app, ctx);
  actionRoutes(app, ctx);
  watchRoutes(app, ctx);
  settingsRoutes(app, ctx);

  if (o.distDir) {
    app.use("*", serveStatic({ root: o.distDir }));
    app.get("*", serveStatic({ root: o.distDir, path: "index.html" }));
  }
  return app;
}
