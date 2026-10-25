import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { Checkouts } from "./checkouts.ts";
import { KINDS } from "./kinds/index.ts";
import { identity } from "./observations.ts";
import { installedToolchains } from "./toolchains.ts";
import { RESTART_CODE, runIn, SelfUpdate } from "./update.ts";
import { runWorker, type WorkerConfig } from "./worker.ts";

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
const workDir = resolve(process.env.FIO_WORK_DIR ?? join(dataDir, "work"));
const url = process.env.FIO_URL ?? `http://localhost:${process.env.PORT ?? 8080}`;
const token =
  process.env.FIO_TOKEN ?? (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "");
const checkouts = new Checkouts({
  workDir,
  cacheMaxMb: Number(process.env.FIO_CACHE_MB ?? 20_000),
  log: (l) => console.error(`[worker] ${l}`),
});

/** The repos the capo manages, so the worker can clone them, plus anything already cloned. */
async function managedRepos(): Promise<string[]> {
  const fromEnv = (process.env.FIO_REPOS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    const res = await fetch(`${url}/api/status`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const status = (await res.json()) as { repos?: string[] };
    return [...new Set([...(status.repos ?? []), ...fromEnv, ...checkouts.cloned()])].sort();
  } catch {
    return [...new Set([...fromEnv, ...checkouts.cloned()])].sort();
  }
}

if (process.argv[2] === "clean") {
  const r = await checkouts.clean();
  console.error(
    `[worker] removed ${r.worktrees.length} worktree(s), dropped ${r.caches.length} cache(s)`,
  );
  for (const [repo, mb] of Object.entries(r.sizes))
    console.error(`[worker] cache ${repo}: ${mb} MB`);
  process.exit(0);
}
const credentials = [
  ...(has("gh", ["auth", "token"]) ? ["gh"] : []),
  ...(has("claude", ["--version"]) ? ["claude"] : []),
  ...(has("codex", ["--version"]) ? ["codex"] : []),
  ...(has("sprite", ["--version"]) ? ["sprite"] : []),
  ...(process.env.ANTHROPIC_API_KEY || existsSync(join(dataDir, "anthropic.key"))
    ? ["anthropic"]
    : []),
  ...(process.env.OPENAI_API_KEY || existsSync(join(dataDir, "openai.key")) ? ["openai"] : []),
];

const head = await runIn(root)("git", ["rev-parse", "HEAD"]);
const cfg: WorkerConfig = {
  id: process.env.FIO_WORKER_ID ?? hostname().replace(/\.local$/, ""),
  url,
  token,
  place: process.env.FIO_WORKER_PLACE === "sprite" ? "sprite" : "local",
  details: await identity(root),
  dataDir,
  maxJobs: Number(process.env.FIO_WORKER_JOBS ?? 2),
  credentials,
  repos: await managedRepos(),
  tools: await installedToolchains(),
  autoProvision: process.env.FIO_AUTO_PROVISION !== "0",
  waitMs: 25_000,
  rules: loadRules(join(root, "skills")),
  ...(head.code === 0 && head.out ? { commit: head.out } : {}),
};

const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());
const log = (l: string) => console.error(`[worker] ${l}`);

// Self-update: every FIO_UPDATE_MINUTES (0 turns it off), while no job runs, follow
// origin/main of the fio checkout this worker runs from, then exit for the supervisor.
const updateMinutes = Number(process.env.FIO_UPDATE_MINUTES ?? 10);
const updater = updateMinutes > 0 ? await SelfUpdate.start({ run: runIn(root), log }) : null;

/** The restart, recorded on the capo as a finished job so the Jobs panel shows it. */
async function recordRestart(to: string, error?: string) {
  await fetch(`${url}/api/workers/${encodeURIComponent(cfg.id)}/restart`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      project: process.env.FIO_SELF_REPO ?? "joshrotenberg/fio",
      from: updater?.from ?? cfg.details?.commit ?? "unknown",
      to,
      ...(error ? { error } : {}),
    }),
  }).catch((e) => log(`recording the restart: ${e}`));
}

let restartRequested = false;
try {
  let n = 0;
  for (;;) {
    n += await runWorker(
      cfg,
      {
        kinds: KINDS,
        fetch,
        checkouts,
        repos: managedRepos,
        onRestart: () => {
          restartRequested = true;
        },
        installed: async () => [
          ...(await installedToolchains()),
          ...(has("mise", ["--version"]) ? ["mise"] : []),
        ],
        log,
        ...(updater
          ? {
              update: {
                everyMs: updateMinutes * 60_000,
                ready: async () => (await updater.pending()) !== null,
              },
            }
          : {}),
      },
      { signal: abort.signal },
    );
    if (restartRequested && !abort.signal.aborted) {
      await recordRestart(cfg.details?.commit ?? "unknown");
      log(`restart requested; exiting ${RESTART_CODE}`);
      process.exit(RESTART_CODE);
    }
    const to = updater?.target;
    if (!to || abort.signal.aborted) break;
    try {
      await updater.apply();
      await recordRestart(to);
      log(
        `updated ${updater.from.slice(0, 7)} to ${to.slice(0, 7)}; exiting ${RESTART_CODE} to restart`,
      );
      process.exit(RESTART_CODE);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      await recordRestart(to, error);
      log(
        `self-update to ${to.slice(0, 7)} failed, staying on ${updater.from.slice(0, 7)}: ${error}`,
      );
    }
  }
  log(`stopped after ${n} jobs`);
} catch (e) {
  log(String(e));
  process.exit(1);
}
