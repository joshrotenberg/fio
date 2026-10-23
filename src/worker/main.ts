import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { KINDS } from "./kinds/index.ts";
import { runWorker, type WorkerConfig } from "./worker.ts";

/** Repos checked out under the repos dir, as owner/name. */
function findRepos(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const owner of readdirSync(dir, { withFileTypes: true })) {
    if (!owner.isDirectory() || owner.name.startsWith(".")) continue;
    for (const repo of readdirSync(join(dir, owner.name), { withFileTypes: true })) {
      if (repo.isDirectory() && existsSync(join(dir, owner.name, repo.name, ".git"))) {
        out.push(`${owner.name}/${repo.name}`);
      }
    }
  }
  return out.sort();
}

/** Every Markdown file under skills/, joined, so each harness gets the same rules. */
function loadRules(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8").trim())
    .join("\n\n");
}

function has(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const root = resolve(import.meta.dirname, "../..");
const dataDir = resolve(process.env.FIO_DATA ?? join(root, "data"));
const tokenFile = join(dataDir, "fio.token");
const reposDir = resolve(process.env.FIO_REPOS_DIR ?? join(homedir(), "Code/github.com"));
const credentials = [
  ...(has("gh", ["auth", "token"]) ? ["gh"] : []),
  ...(has("claude", ["--version"]) ? ["claude"] : []),
  ...(has("codex", ["--version"]) ? ["codex"] : []),
  ...(process.env.ANTHROPIC_API_KEY || existsSync(join(dataDir, "anthropic.key"))
    ? ["anthropic"]
    : []),
];

const cfg: WorkerConfig = {
  id: process.env.FIO_WORKER_ID ?? hostname().replace(/\.local$/, ""),
  url: process.env.FIO_URL ?? `http://localhost:${process.env.PORT ?? 8080}`,
  token:
    process.env.FIO_TOKEN ?? (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : ""),
  place: "local",
  reposDir,
  dataDir,
  maxJobs: Number(process.env.FIO_WORKER_JOBS ?? 2),
  credentials,
  repos: findRepos(reposDir),
  waitMs: 25_000,
  rules: loadRules(join(root, "skills")),
};

const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());
runWorker(
  cfg,
  { kinds: KINDS, fetch, log: (l) => console.error(`[worker] ${l}`) },
  { signal: abort.signal },
)
  .then((n) => console.error(`[worker] stopped after ${n} jobs`))
  .catch((e) => {
    console.error(`[worker] ${e}`);
    process.exit(1);
  });
