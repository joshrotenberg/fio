import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { Store } from "./db.ts";
import { DashboardCache, findGitHubToken, GitHubApi } from "./github.ts";
import { JobStore } from "./jobs.ts";
import { Providers } from "./providers/index.ts";

const root = resolve(import.meta.dirname, "../..");
const dataDir = resolve(process.env.FIO_DATA ?? join(root, "data"));
mkdirSync(dataDir, { recursive: true });

const tokenFile = join(dataDir, "fio.token");
const token =
  process.env.FIO_TOKEN ?? (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "");

const repos = (process.env.FIO_REPOS ?? "joshrotenberg/fio,joshrotenberg/parole")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const store = new Store(join(dataDir, "fio.db"));
const jobs = new JobStore(store.db);
const providers = new Providers({ dataDir });
const capo = providers.capo();
const github = new GitHubApi(findGitHubToken(dataDir));
const dashboard = new DashboardCache(github, repos);
const dist = join(root, "dist");
const app = createApp(store, {
  token,
  capo,
  providers: providers.info,
  github,
  dashboard,
  repos,
  jobs,
  distDir: existsSync(dist) ? dist : undefined,
});

const port = Number(process.env.PORT ?? 8080);
serve({ fetch: app.fetch, port }, () => {
  console.error(
    `fio on :${port} (capo ${capo.id}/${capo.model}, github ${github.configured ? "ok" : "none"}, data ${dataDir}${token ? ", token auth" : ", no auth"})`,
  );
});
