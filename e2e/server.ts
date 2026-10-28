/**
 * The app as the screenshots see it: the built client, the real server, the fixture database
 * in a temporary data dir, a fixture GitHub, and the clock frozen at the fixture's NOW (it
 * still ticks, from there). POST /__reset starts over from a fresh fixture and restarts the
 * clock at NOW, so every screenshot begins from the same state.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import type { Provider } from "../src/server/providers/types.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { ResearchStore } from "../src/server/research.ts";
import { Watch } from "../src/server/watch.ts";
import { DASHBOARD, FixtureGitHub, NOW, REPOS, seed, seedResearch } from "./fixture.ts";

const RealDate = Date;
let offset = 0;
class FrozenDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + offset);
    else super(...(args as [number]));
  }
  static override now() {
    return RealDate.now() + offset;
  }
}
globalThis.Date = FrozenDate as DateConstructor;

/** The screenshots never start a turn; a capo that is asked anyway says so. */
const capo: Provider = {
  id: "anthropic",
  model: "claude-opus-5-5",
  capabilities: { tools: true, json: true },
  // biome-ignore lint/correctness/useYield: it refuses before yielding anything
  async *stream() {
    throw new Error("no model calls in the screenshots");
  },
  async json() {
    throw new Error("no model calls in the screenshots");
  },
};

const dist = resolve(import.meta.dirname, "../dist");
let dir = "";

function fresh() {
  offset = NOW - RealDate.now();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "fio-shots-"));
  const store = new Store(join(dir, "fio.db"));
  const repos = new RepoList(store.db, REPOS);
  const jobs = new JobStore(store.db);
  const actions = new ActionStore(store.db);
  const github = new FixtureGitHub();
  const watch = new Watch(store.db, jobs, "josh", { github, actions });
  const records = new RecordStore(store.db);
  seed({ store, jobs, actions });
  const research = new ResearchStore(store.db, records, { dir: join(dir, "outputs", "research") });
  seedResearch(research);
  // The watch loop looked a few minutes ago, without acting on what it saw.
  const looked = NOW - 4 * 60_000;
  const candidates = watch.preview({ repos: DASHBOARD, fetched_at: looked, error: null }, looked);
  for (const c of candidates) {
    store.db
      .prepare("UPDATE work SET context = ? WHERE repo = ? AND action = ? AND number = ?")
      .run(JSON.stringify(c.context), `${c.repo.owner}/${c.repo.name}`, c.action, c.number);
  }
  return createApp(store, {
    token: "",
    capo,
    providers: [
      { id: "anthropic", model: "claude-opus-5-5", configured: true },
      { id: "claude-code", model: "sonnet", configured: true },
      { id: "openai", model: "gpt-5", configured: false },
    ],
    github,
    dashboard: new DashboardCache(github, () => repos.list()),
    repos,
    jobs,
    watch,
    actions,
    records,
    research,
    outputsDir: join(dir, "outputs"),
    summarizeEvery: 0,
    distDir: dist,
  });
}

let app = fresh();
const port = Number(process.env.PORT ?? 8798);
serve(
  {
    port,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/__reset") {
        app = fresh();
        return new Response("ok");
      }
      return app.fetch(req);
    },
  },
  () => console.error(`screenshot server on :${port}`),
);

process.on("SIGTERM", () => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
});
