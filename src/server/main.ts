import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import type { Release } from "../shared/releases.ts";
import { ActionStore } from "./actions.ts";
import { ProfileLearner } from "./agents/profile.ts";
import { TopicTagger } from "./agents/tag.ts";
import { contextBudgetFrom, createApp } from "./app.ts";
import { Deployment, readBuild } from "./build.ts";
import { Store } from "./db.ts";
import { Deployer, deployConfig } from "./deploy.ts";
import { DashboardCache, findGitHubToken, GitHubApi } from "./github.ts";
import { JobStore } from "./jobs.ts";
import { Lanes } from "./lanes.ts";
import { Pause } from "./pause.ts";
import { modelFor, profileFor } from "./profiles.ts";
import { Providers } from "./providers/index.ts";
import { Publications } from "./publications.ts";
import { RecordStore } from "./records.ts";
import { RepoProfiles } from "./repoprofile.ts";
import { RepoList } from "./repos.ts";
import { ResearchStore } from "./research.ts";
import { RepoSettingsStore } from "./settings.ts";
import { Sprites } from "./sprites.ts";
import { TagStore } from "./tags.ts";
import { Watch } from "./watch.ts";

const root = resolve(import.meta.dirname, "../..");
const dataDir = resolve(process.env.FIO_DATA ?? join(root, "data"));
mkdirSync(dataDir, { recursive: true });

const tokenFile = join(dataDir, "fio.token");
const token =
  process.env.FIO_TOKEN ?? (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "");

const store = new Store(join(dataDir, "fio.db"));
// FIO_REPOS seeds the list the first time; after that it is managed from the chat.
const repos = new RepoList(
  store.db,
  (process.env.FIO_REPOS ?? "joshrotenberg/fio,joshrotenberg/parole")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
// The global pause: watch passes and claims stop; running jobs finish.
const pause = new Pause(store.db);
const jobs = new JobStore(store.db, {
  patienceMs: Number(process.env.FIO_PLACEMENT_PATIENCE ?? 120) * 1000,
  paused: () => pause.paused(),
});
// Resuming, by hand or when the end time passes, wakes workers waiting on a claim at once.
pause.events.on("changed", (state: { paused: boolean }) => {
  console.error(`pause: ${state.paused ? "paused" : "resumed"}`);
  if (!state.paused) jobs.events.emit("job", null);
});
setInterval(() => pause.state(), 30_000).unref();
const providers = new Providers({ dataDir });
const capo = providers.capo();
const github = new GitHubApi(findGitHubToken(dataDir));
const dashboard = new DashboardCache(github, () => repos.list());
const me = process.env.FIO_GITHUB_LOGIN ?? (await github.login().catch(() => null)) ?? "";
const actions = new ActionStore(store.db);
// The commit this capo runs: build.json from deploy.sh, or the checkout's HEAD.
const selfRepo = process.env.FIO_SELF_REPO?.trim() || "joshrotenberg/fio";
const buildInfo = readBuild(root);
const build = new Deployment(buildInfo, { repo: selfRepo, github });
// Deploy once merges settle: with FIO_DEPLOY_SPRITE set, the watch tick queues a deploy when main
// is ahead of the deployed commit and no merge landed for FIO_DEPLOY_SETTLE_MINUTES.
const deployer = new Deployer(jobs, deployConfig(), {
  github,
  deployed: () => buildInfo.commit,
  settleMs: Number(process.env.FIO_DEPLOY_SETTLE_MINUTES ?? 10) * 60_000,
});
const publications = new Publications(store.db, github, (text) => {
  store.add("assistant", [{ type: "text", text }], { provider: "fio", model: "release" });
});
setInterval(
  () => void publications.refresh().catch((e) => console.error("publication refresh:", e)),
  60_000,
).unref();
const afterMerge = (merged: { repo: string; number: number; sha: string; release?: Release }) => {
  void publications
    .track(merged.repo, merged.number, merged.release)
    .catch((e) => console.error("release publication:", e));
  deployer.merged(merged);
};
const lanes = new Lanes(store.db);
const records = new RecordStore(store.db, { notesDir: join(dataDir, "outputs", "notes") });
const settings = new RepoSettingsStore(store.db, { records });
// The watch loop: every FIO_WATCH_MINUTES (0 disables), repo state becomes jobs or proposals.
// A finished job also starts a pass for its repo on a fresh dashboard, 30 seconds later.
const watchMinutes = Number(process.env.FIO_WATCH_MINUTES ?? 10);
const watch = new Watch(store.db, jobs, me, {
  github,
  actions,
  afterMerge,
  settings,
  lanes,
  refresh: watchMinutes > 0 ? () => dashboard.get(true) : undefined,
  paused: () => pause.paused(),
});
const research = new ResearchStore(store.db, records, {
  dir: join(dataDir, "outputs", "research"),
});
const tags = new TagStore(store.db);
const cheapModel = process.env.FIO_TAG_MODEL ?? modelFor(capo.id, profileFor("tag_topics"));
const tagger = new TopicTagger(tags, cheapModel ? providers.withModel(capo.id, cheapModel) : capo);
// A tick drains one item; writes and chat never wait on a classifier call.
setInterval(
  () => void tagger.tick().catch((e) => console.error("tagging failed:", e)),
  1000,
).unref();
// Repo profiles (#133): seeded on first use and learned from job reports, on the cheap tier.
const profiles = new RepoProfiles(store.db, records);
const profileModel = modelFor(capo.id, profileFor("repo_profile"));
const learner = new ProfileLearner({
  profiles,
  provider: profileModel ? providers.withModel(capo.id, profileModel) : capo,
  github,
  repos: () => repos.list(),
});
setInterval(() => void learner.tick(), 2000).unref();
// Sprite workers the capo may wake when work waits; none by default.
const sprites = new Sprites({
  names: (process.env.FIO_SPRITE_WORKERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  wakeMs: Number(process.env.FIO_SPRITE_WAKE_MINUTES ?? 5) * 60_000,
  log: (l) => console.error(`sprites: ${l}`),
});
// A paused fio claims nothing, so it does not wake Sprite workers for queued jobs either.
if (sprites.list().length)
  setInterval(() => {
    if (!pause.paused()) void sprites.wakeIfNeeded(jobs);
  }, 30_000);
const architectureFile = join(root, "docs/architecture.md");
const architecture = existsSync(architectureFile) ? readFileSync(architectureFile, "utf8") : "";
const dist = join(root, "dist");
const port = Number(process.env.PORT ?? 8080);
const selfUrl = process.env.FIO_SELF_URL ?? `http://127.0.0.1:${port}`;
const app = createApp(store, {
  token,
  selfUrl,
  capo,
  providers: providers.info,
  github,
  dashboard,
  repos,
  settings,
  jobs,
  watch,
  lanes,
  profiles,
  learner,
  pause,
  actions,
  records,
  research,
  tags,
  outputsDir: join(dataDir, "outputs"),
  uploadsDir: join(dataDir, "uploads"),
  sprites,
  summarizeEvery: Number(process.env.FIO_SUMMARIZE_EVERY ?? 20),
  contextBudget: contextBudgetFrom(),
  architecture,
  afterMerge,
  build,
  publications,
  distDir: existsSync(dist) ? dist : undefined,
});

if (watchMinutes > 0) {
  const tick = async () => {
    try {
      const touched = await watch.tick(await dashboard.get(true));
      if (touched.length) {
        console.error(
          `watch: ${touched.map((w) => `${w.action} ${w.repo}#${w.number} ${w.status}`).join("; ")}`,
        );
      }
    } catch (e) {
      console.error("watch failed:", e);
    }
    try {
      const job = await deployer.tick();
      if (job) console.error(`deploy: queued ${job.id} (${job.input.reason})`);
    } catch (e) {
      console.error("deploy check failed:", e);
    }
  };
  setTimeout(tick, 15_000);
  setInterval(tick, watchMinutes * 60_000);
}

serve({ fetch: app.fetch, port }, () => {
  console.error(
    `fio on :${port} (capo ${capo.id}/${capo.model}, commit ${buildInfo.commit?.slice(0, 7) ?? "unknown"}, github ${me || "none"}, watch ${watchMinutes > 0 ? `every ${watchMinutes} min` : "off"}, data ${dataDir}${token ? ", token auth" : ", no auth"})`,
  );
});
