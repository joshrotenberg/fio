import { execFile } from "node:child_process";

/** The exit code that asks the supervisor (or launchd) to start the worker again. */
export const RESTART_CODE = 75;

/** Run a command in the fio checkout; never throws, the code says how it went. */
export type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;

export function runIn(cwd: string): Run {
  return (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, out: `${stdout}${code ? stderr : ""}`.trim() });
      });
    });
}

/**
 * The worker updating itself. It remembers the commit it started from; `pending` fetches and
 * says whether the remote branch has moved past it and the checkout can follow (on that
 * branch, no local changes, a fast-forward); `apply` fast-forwards and runs `npm ci`, and
 * puts the checkout back when that fails. The caller only asks while no job runs.
 */
export class SelfUpdate {
  /** The commit the running code came from. */
  readonly from: string;
  /** The commit `pending` found to move to. */
  target: string | null = null;
  private failed = new Set<string>();
  private said = new Set<string>();
  private o: { run: Run; remote: string; branch: string; log: (l: string) => void };

  private constructor(
    from: string,
    o: { run: Run; remote: string; branch: string; log: (l: string) => void },
  ) {
    this.from = from;
    this.o = o;
  }

  static async start(o: {
    run: Run;
    remote?: string;
    branch?: string;
    log?: (l: string) => void;
  }): Promise<SelfUpdate | null> {
    const head = await o.run("git", ["rev-parse", "HEAD"]);
    if (head.code !== 0) return null;
    return new SelfUpdate(head.out, {
      run: o.run,
      remote: o.remote ?? "origin",
      branch: o.branch ?? "main",
      log: o.log ?? (() => {}),
    });
  }

  /** Log a reason once per target, so an idle worker does not repeat it every check. */
  private skip(to: string, why: string): null {
    if (!this.said.has(`${to} ${why}`))
      this.o.log(`self-update to ${to.slice(0, 7)} skipped: ${why}`);
    this.said.add(`${to} ${why}`);
    return null;
  }

  async pending(): Promise<string | null> {
    const { run, remote, branch } = this.o;
    const fetched = await run("git", ["fetch", "--quiet", remote, branch]);
    if (fetched.code !== 0) {
      this.o.log(`self-update: fetch failed: ${fetched.out.split("\n")[0]}`);
      return null;
    }
    const to = (await run("git", ["rev-parse", `${remote}/${branch}`])).out;
    if (!to || to === this.from || this.failed.has(to)) return null;
    const on = await run("git", ["symbolic-ref", "--short", "HEAD"]);
    if (on.out !== branch)
      return this.skip(to, `the checkout is on ${on.out || "a detached head"}, not ${branch}`);
    const dirty = await run("git", ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty.code !== 0 || dirty.out) return this.skip(to, "the checkout has local changes");
    const ff = await run("git", ["merge-base", "--is-ancestor", "HEAD", to]);
    if (ff.code !== 0)
      return this.skip(to, `${branch} does not fast-forward to ${remote}/${branch}`);
    this.target = to;
    return to;
  }

  /** Move the checkout to the target and install its dependencies; throws when that fails. */
  async apply(): Promise<void> {
    const to = this.target;
    if (!to) throw new Error("no update pending");
    const { run } = this.o;
    const before = (await run("git", ["rev-parse", "HEAD"])).out;
    const merged = await run("git", ["merge", "--ff-only", "--quiet", to]);
    if (merged.code !== 0) return this.fail(to, `git merge --ff-only: ${merged.out}`);
    const ci = await run("npm", ["ci", "--no-audit", "--no-fund"]);
    if (ci.code === 0) return;
    // Back to the code that is running, with its dependencies, so a later restart still works.
    await run("git", ["reset", "--keep", before]);
    await run("npm", ["ci", "--no-audit", "--no-fund"]);
    return this.fail(to, `npm ci: ${ci.out.split("\n").slice(-5).join(" | ")}`);
  }

  private fail(to: string, error: string): never {
    this.failed.add(to);
    this.target = null;
    throw new Error(error);
  }
}
