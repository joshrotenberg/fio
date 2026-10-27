import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorkerDetails } from "../shared/jobs.ts";

const exec = promisify(execFile);

export type CheckoutsOptions = {
  /** Where clones, worktrees and caches live. */
  workDir: string;
  /** Clone URL for a repo; GitHub by default, a local path in tests. */
  urlFor?: (repo: string) => string;
  /** How long a failed job's worktree is kept for inspection. */
  keepFailedMs?: number;
  /** Cache size per repo before it is dropped, in MB. */
  cacheMaxMb?: number;
  log?: (line: string) => void;
};

const KEEP_MARKER = ".fio-keep-until";

/**
 * A worker's own checkouts: one base clone per repo, one worktree per job on a throwaway
 * branch from the default branch, removed when the job ends (kept a day when it failed), and
 * build caches shared per repo outside the worktrees so `target/` and friends do not grow
 * inside every job.
 */
export class Checkouts {
  private o: Required<CheckoutsOptions>;
  /** One git operation on a base clone at a time: two jobs fetching at once fight over refs. */
  private observation: WorkerDetails["checkouts"];
  private locks = new Map<string, Promise<unknown>>();
  private starts = new Map<string, string>();

  constructor(o: CheckoutsOptions) {
    this.o = {
      urlFor: (repo) => `https://github.com/${repo}.git`,
      keepFailedMs: 24 * 3600_000,
      cacheMaxMb: 20_000,
      log: () => {},
      ...o,
    };
    mkdirSync(this.o.workDir, { recursive: true });
  }

  basePath(repo: string): string {
    return join(this.o.workDir, ...repo.split("/"));
  }

  worktreePath(repo: string, jobId: string): string {
    return join(`${this.basePath(repo)}.jobs`, jobId);
  }

  cachePath(repo: string): string {
    return `${this.basePath(repo)}.cache`;
  }

  /** Repos with a base clone already here, as owner/name. */
  cloned(): string[] {
    const out: string[] = [];
    if (!existsSync(this.o.workDir)) return out;
    for (const owner of readdirSync(this.o.workDir, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      for (const repo of readdirSync(join(this.o.workDir, owner.name), { withFileTypes: true })) {
        if (
          repo.isDirectory() &&
          !repo.name.endsWith(".jobs") &&
          !repo.name.endsWith(".cache") &&
          existsSync(join(this.o.workDir, owner.name, repo.name, ".git"))
        ) {
          out.push(`${owner.name}/${repo.name}`);
        }
      }
    }
    return out.sort();
  }

  /** Disk usage can be slow on a large cache. Measure asynchronously, at most once a minute. */
  async observations(): Promise<NonNullable<WorkerDetails["checkouts"]>> {
    if (this.observation && Date.now() - this.observation.observed_at < 60_000)
      return this.observation;
    const repos = this.cloned();
    const worktrees = repos.flatMap((repo) => {
      const dir = `${this.basePath(repo)}.jobs`;
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => ({ repo, job_id: e.name }));
    });
    let disk_mb: number | null = null;
    try {
      const { stdout } = await exec("du", ["-sk", this.o.workDir], { timeout: 2000 });
      const kb = Number(stdout.trim().split(/\s+/)[0]);
      if (Number.isFinite(kb)) disk_mb = Math.round(kb / 1024);
    } catch {
      /* An unavailable measurement stays unknown. */
    }
    this.observation = { repos, worktrees, disk_mb, observed_at: Date.now() };
    return this.observation;
  }

  private locked<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repo) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      repo,
      next.catch(() => {}),
    );
    return next;
  }

  /** The base clone, fresh: cloned when missing, fetched when present. */
  base(repo: string): Promise<string> {
    return this.locked(repo, () => this.baseUnlocked(repo));
  }

  private async baseUnlocked(repo: string): Promise<string> {
    const path = this.basePath(repo);
    if (!existsSync(join(path, ".git"))) {
      mkdirSync(join(path, ".."), { recursive: true });
      const url = this.o.urlFor(repo);
      this.o.log(`cloning ${repo}`);
      if (url.startsWith("https://github.com/")) {
        await exec("gh", ["repo", "clone", repo, path, "--", "--quiet"]);
      } else {
        await exec("git", ["clone", "--quiet", url, path]);
      }
    } else {
      await exec("git", ["-C", path, "fetch", "--quiet", "--prune", "origin"]);
    }
    await exec("git", ["-C", path, "remote", "set-head", "origin", "--auto"]);
    // Recorded conflict resolutions replay in the next merge; worktrees share the rr-cache.
    await exec("git", ["-C", path, "config", "rerere.enabled", "true"]);
    await exec("git", ["-C", path, "config", "rerere.autoUpdate", "true"]);
    return path;
  }

  async defaultBranch(repo: string): Promise<string> {
    const { stdout } = await exec("git", [
      "-C",
      this.basePath(repo),
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    return stdout.trim().replace(/^origin\//, "");
  }

  /** A worktree for one job, on its own branch from the default branch. */
  async worktree(repo: string, jobId: string): Promise<string> {
    const base = await this.base(repo);
    const path = this.worktreePath(repo, jobId);
    if (existsSync(path)) {
      const { stdout } = await exec("git", ["-C", path, "rev-parse", "HEAD"]);
      this.starts.set(`${repo}:${jobId}`, stdout.trim());
      return path;
    }
    mkdirSync(join(path, ".."), { recursive: true });
    const branch = await this.defaultBranch(repo);
    await exec("git", [
      "-C",
      base,
      "worktree",
      "add",
      "--quiet",
      "-b",
      `job/${jobId.slice(0, 8)}`,
      path,
      `origin/${branch}`,
    ]);
    const { stdout } = await exec("git", ["-C", path, "rev-parse", "HEAD"]);
    this.starts.set(`${repo}:${jobId}`, stdout.trim());
    return path;
  }

  /** Committed, staged, unstaged, and untracked paths, excluding ignored build outputs. */
  async changedFiles(repo: string, jobId: string): Promise<string[]> {
    const start = this.starts.get(`${repo}:${jobId}`);
    if (!start) return [];
    const path = this.worktreePath(repo, jobId);
    const [diff, untracked] = await Promise.all([
      exec("git", ["-C", path, "diff", "--name-only", "-z", start, "--"]),
      exec("git", ["-C", path, "ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    return [
      ...new Set([...diff.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean)),
    ].sort();
  }

  /** The job is over: remove its worktree, or keep it a while when the job failed. */
  async release(repo: string, jobId: string, failed = false, now = Date.now()): Promise<void> {
    const path = this.worktreePath(repo, jobId);
    this.starts.delete(`${repo}:${jobId}`);
    if (!existsSync(path)) return;
    if (failed) {
      writeFileSync(join(path, KEEP_MARKER), String(now + this.o.keepFailedMs));
      this.o.log(`keeping failed worktree ${path}`);
      return;
    }
    await this.remove(repo, path);
  }

  private remove(repo: string, path: string) {
    return this.locked(repo, () => this.removeUnlocked(repo, path));
  }

  private async removeUnlocked(repo: string, path: string) {
    const base = this.basePath(repo);
    try {
      await exec("git", ["-C", base, "worktree", "remove", "--force", path]);
    } catch {
      rmSync(path, { recursive: true, force: true });
    }
    await exec("git", ["-C", base, "worktree", "prune"]).catch(() => {});
    // The job branch is disposable; the agent's real branches are pushed.
    const name = `job/${path.split("/").pop()?.slice(0, 8)}`;
    await exec("git", ["-C", base, "branch", "-D", name]).catch(() => {});
  }

  /** Build caches for a repo, as environment variables for its jobs. */
  cacheEnv(repo: string): Record<string, string> {
    const c = this.cachePath(repo);
    mkdirSync(c, { recursive: true });
    return {
      CARGO_TARGET_DIR: join(c, "target"),
      MIX_BUILD_PATH: join(c, "_build"),
      MIX_DEPS_PATH: join(c, "deps"),
      npm_config_cache: join(c, "npm"),
      ZIG_GLOBAL_CACHE_DIR: join(c, "zig-global"),
      ZIG_LOCAL_CACHE_DIR: join(c, "zig-local"),
      GOCACHE: join(c, "go-build"),
      GOMODCACHE: join(c, "go-mod"),
    };
  }

  /** Kept worktrees past their hold are removed; caches over the cap are dropped. */
  async clean(
    now = Date.now(),
  ): Promise<{ worktrees: string[]; caches: string[]; sizes: Record<string, number> }> {
    const worktrees: string[] = [];
    const caches: string[] = [];
    const sizes: Record<string, number> = {};
    for (const repo of this.cloned()) {
      const jobs = `${this.basePath(repo)}.jobs`;
      if (existsSync(jobs)) {
        for (const d of readdirSync(jobs)) {
          const path = join(jobs, d);
          const marker = join(path, KEEP_MARKER);
          const until = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : 0;
          if (!existsSync(marker) || until <= now) {
            await this.remove(repo, path);
            worktrees.push(path);
          }
        }
      }
      const cache = this.cachePath(repo);
      if (existsSync(cache)) {
        const mb = dirSizeMb(cache);
        sizes[repo] = mb;
        if (mb > this.o.cacheMaxMb) {
          rmSync(cache, { recursive: true, force: true });
          caches.push(cache);
          this.o.log(`dropped cache ${cache} (${mb} MB)`);
        }
      }
    }
    return { worktrees, caches, sizes };
  }
}

export function dirSizeMb(path: string): number {
  let bytes = 0;
  const walk = (p: string) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) bytes += statSync(full).size;
    }
  };
  walk(path);
  return Math.round(bytes / 1_048_576);
}
