import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Checkouts, dirSizeMb } from "../src/worker/checkouts.ts";

let root: string;
let origin: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

beforeAll(() => {
  // Git hooks (lefthook on pre-push) export GIT_DIR and friends; left in place, every git
  // call here and in Checkouts would act on the repo being pushed instead of the temp repos.
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  root = mkdtempSync(join(tmpdir(), "fio-checkouts-"));
  origin = join(root, "origin.git");
  const src = join(root, "src");
  execFileSync("git", ["init", "-q", "-b", "trunk", src]);
  writeFileSync(join(src, "README.md"), "hello\n");
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  execFileSync("git", ["clone", "-q", "--bare", src, origin]);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Checkouts", () => {
  it("clones once, adds a worktree per job on the default branch, and releases it", async () => {
    const c = new Checkouts({ workDir: join(root, "work"), urlFor: () => origin, cacheMaxMb: 1 });
    expect(c.cloned()).toEqual([]);
    const wt = await c.worktree("josh/demo", "job-aaaaaaaa-1");
    expect(wt).toBe(join(root, "work", "josh", "demo.jobs", "job-aaaaaaaa-1"));
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("hello\n");
    expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("job/job-aaaa");
    expect(await c.defaultBranch("josh/demo")).toBe("trunk");
    expect(c.cloned()).toEqual(["josh/demo"]);
    // A second job gets its own worktree; the base is fetched, not recloned.
    const wt2 = await c.worktree("josh/demo", "job-bbbbbbbb-2");
    expect(wt2).not.toBe(wt);
    const observation = await c.observations();
    expect(observation.repos).toEqual(["josh/demo"]);
    expect(observation.worktrees).toEqual([
      { repo: "josh/demo", job_id: "job-aaaaaaaa-1" },
      { repo: "josh/demo", job_id: "job-bbbbbbbb-2" },
    ]);
    expect(observation.disk_mb).toBeGreaterThanOrEqual(0);
    expect(await c.observations()).toBe(observation);
    await c.release("josh/demo", "job-aaaaaaaa-1");
    expect(existsSync(wt)).toBe(false);
    expect(git(c.basePath("josh/demo"), "branch", "--list", "job/job-aaaa")).toBe("");
    expect(existsSync(wt2)).toBe(true);
    await c.release("josh/demo", "job-bbbbbbbb-2");
  });

  it("captures committed and unfinished paths without ignored outputs", async () => {
    const c = new Checkouts({ workDir: join(root, "tag-work"), urlFor: () => origin });
    const wt = await c.worktree("josh/demo", "tag-job");
    writeFileSync(join(wt, "README.md"), "changed\n");
    git(wt, "add", "README.md");
    git(
      wt,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "-m",
      "feat: change readme",
    );
    writeFileSync(join(wt, "staged.txt"), "staged");
    git(wt, "add", "staged.txt");
    writeFileSync(join(wt, "untracked file.txt"), "new");
    writeFileSync(join(wt, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(wt, "ignored.txt"), "output");
    expect(await c.changedFiles("josh/demo", "tag-job")).toEqual([
      ".gitignore",
      "README.md",
      "staged.txt",
      "untracked file.txt",
    ]);
    await c.release("josh/demo", "tag-job");
    expect(await c.changedFiles("josh/demo", "tag-job")).toEqual([]);
  });

  it("serializes concurrent worktrees on one repo", async () => {
    const c = new Checkouts({ workDir: join(root, "work4"), urlFor: () => origin });
    const paths = await Promise.all(
      ["j1", "j2", "j3"].map((j) => c.worktree("josh/demo", `${j}-xxxxxxxx`)),
    );
    expect(new Set(paths).size).toBe(3);
    for (const p of paths) expect(existsSync(join(p, "README.md"))).toBe(true);
    await Promise.all(["j1", "j2", "j3"].map((j) => c.release("josh/demo", `${j}-xxxxxxxx`)));
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it("keeps a failed job's worktree until the hold passes, then clean removes it", async () => {
    const c = new Checkouts({
      workDir: join(root, "work2"),
      urlFor: () => origin,
      keepFailedMs: 1000,
    });
    const wt = await c.worktree("josh/demo", "job-cccccccc-3");
    await c.release("josh/demo", "job-cccccccc-3", true, 5000);
    expect(existsSync(wt)).toBe(true);
    expect((await c.clean(5500)).worktrees).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect((await c.clean(6001)).worktrees).toEqual([wt]);
    expect(existsSync(wt)).toBe(false);
  });

  it("sets cache env outside the worktree and drops a cache over the cap", async () => {
    const c = new Checkouts({ workDir: join(root, "work3"), urlFor: () => origin, cacheMaxMb: 0 });
    const env = c.cacheEnv("josh/demo");
    expect(env.CARGO_TARGET_DIR).toBe(join(root, "work3", "josh", "demo.cache", "target"));
    expect(env.MIX_BUILD_PATH).toContain("demo.cache");
    await c.base("josh/demo");
    writeFileSync(join(c.cachePath("josh/demo"), "big"), "x".repeat(2_000_000));
    expect(dirSizeMb(c.cachePath("josh/demo"))).toBe(2);
    const r = await c.clean();
    expect(r.caches).toEqual([c.cachePath("josh/demo")]);
    expect(r.sizes["josh/demo"]).toBe(2);
    expect(existsSync(c.cachePath("josh/demo"))).toBe(false);
  });
});
