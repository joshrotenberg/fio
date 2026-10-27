import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { check, checkCommand, stripAnsi } from "../src/worker/kinds/check.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";

const dirs: string[] = [];
const dir = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "fio-check-"));
  dirs.push(d);
  for (const [n, t] of Object.entries(files)) writeFileSync(join(d, n), t);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("checkCommand", () => {
  it("picks the repo's own check from its files", () => {
    expect(checkCommand(dir({ "package.json": '{"scripts":{"check":"x","test":"y"}}' }))).toBe(
      "npm ci --no-audit --no-fund && npm run check",
    );
    expect(checkCommand(dir({ "package.json": '{"scripts":{"test":"y"}}' }))).toBe(
      "npm ci --no-audit --no-fund && npm test",
    );
    expect(checkCommand(dir({ "Cargo.toml": "" }))).toContain("cargo clippy");
    expect(checkCommand(dir({ "mix.exs": "" }))).toContain("mix test");
    expect(checkCommand(dir({ "bb.edn": "{:tasks {check {:task 1}}}" }))).toBe("bb check");
    expect(checkCommand(dir({ "README.md": "" }))).toBeNull();
  });
});

describe("stripAnsi", () => {
  it("removes colour codes", () => {
    expect(stripAnsi("\u001b[2m   Start at \u001b[22m 17:24")).toBe("   Start at  17:24");
  });
});

describe("check kind", () => {
  it("checks out the sha in the worktree, runs the command, and reports pass or fail", async () => {
    const origin = dir({});
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    writeFileSync(join(origin, "README.md"), "x");
    const g = (...a: string[]) =>
      execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        encoding: "utf8",
      }).trim();
    g("add", ".");
    g("commit", "-q", "-m", "init");
    const sha = g("rev-parse", "HEAD");
    const wt = dir({});
    execFileSync("git", ["clone", "-q", origin, join(wt, "w")]);
    const events: string[] = [];
    const ctx: KindContext = {
      job: {} as KindContext["job"],
      signal: new AbortController().signal,
      dataDir: "/tmp",
      rules: "",
      env: {},
      emit: (e) => events.push(e.text),
      repoPath: () => join(wt, "w"),
    };
    const pass = await check.run({ repo: "x/y", branch: "main", sha, command: "echo fine" }, ctx);
    expect(pass.done?.split("\n")[0]).toBe("CHECKS: pass");
    expect(events).toContain("fine");
    const fail = await check.run(
      { repo: "x/y", branch: "main", sha, command: "echo boom && exit 3" },
      ctx,
    );
    expect(fail.done?.split("\n")[0]).toBe("CHECKS: fail");
    expect(fail.blockers).toContain("boom");
    await expect(
      check.run({ repo: "x/y", branch: "main", sha: "deadbeef", command: "true" }, ctx),
    ).rejects.toThrow("could not check out");
    // Killed by a signal: an error, not a verdict.
    await expect(
      check.run({ repo: "x/y", branch: "main", sha, command: "kill -9 $$" }, ctx),
    ).rejects.toThrow("checks did not finish");
  });
});
