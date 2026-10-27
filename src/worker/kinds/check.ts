import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { JobReportInput } from "../../shared/jobs.ts";
import { hermeticEnv } from "./claude-code.ts";
import { type JobKind, type KindContext, tail } from "./types.ts";

const Input = z.object({
  repo: z.string().describe("owner/name"),
  branch: z.string().min(1),
  sha: z.string().min(1),
  /** Overrides the detected command. */
  command: z.string().optional(),
  timeout_s: z.number().int().min(1).max(7200).default(1800),
});

/** Terminal colour codes have no place in a report. */
export function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are the point
  return s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** The repo's own check command, from its files; the first match wins. */
export function checkCommand(repo: string): string | null {
  const has = (f: string) => existsSync(join(repo, f));
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.check) return "npm ci --no-audit --no-fund && npm run check";
      if (pkg.scripts?.test) return "npm ci --no-audit --no-fund && npm test";
    } catch {}
  }
  if (has("Cargo.toml"))
    return "cargo fmt --all -- --check && cargo clippy --all-targets -- -D warnings && cargo test";
  if (has("mix.exs")) return "mix deps.get && mix format --check-formatted && mix test";
  if (has("bb.edn") && /\bcheck\b/.test(readFileSync(join(repo, "bb.edn"), "utf8")))
    return "bb check";
  if (has("build.zig")) return "zig build test";
  if (has("go.mod")) return "go vet ./... && go test ./...";
  if (has("pyproject.toml")) return "python3 -m pytest";
  return null;
}

export async function sh(
  cmd: string,
  cwd: string,
  ctx: KindContext,
  lines: string[],
  timeoutS: number,
): Promise<number> {
  const child = spawn("sh", ["-c", cmd], {
    cwd,
    env: { ...hermeticEnv(), ...ctx.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timer = setTimeout(() => child.kill(), timeoutS * 1000);
  ctx.signal.addEventListener("abort", () => child.kill());
  const read = async (stream: NodeJS.ReadableStream) => {
    for await (const raw of createInterface({ input: stream })) {
      const line = stripAnsi(raw);
      lines.push(line);
      ctx.emit({ type: "progress", text: line, data: {} });
    }
  };
  const code: number = await new Promise((resolve) => {
    Promise.all([read(child.stdout), read(child.stderr)]).then(() => {});
    // A child ended by a signal has no exit code; report it the way a shell would (128 and up).
    child.on("close", (c, sig) => resolve(c ?? (sig ? 128 : 1)));
  });
  clearTimeout(timer);
  return code;
}

/**
 * Run a repo's checks on a PR head, in the job's worktree. The report's first line is
 * `CHECKS: pass` or `CHECKS: fail`, which the capo records against the head commit; with no
 * CI, this is the check that gates ready and merge.
 */
export const check: JobKind = {
  name: "check",
  needs: (input) => {
    const p = Input.safeParse(input);
    return p.success ? { repos: [p.data.repo] } : {};
  },
  async run(raw, ctx): Promise<JobReportInput> {
    const input = Input.parse(raw);
    const cwd = ctx.repoPath(input.repo);
    const lines: string[] = [];
    ctx.emit({
      type: "status",
      text: `checking ${input.repo} ${input.branch} at ${input.sha.slice(0, 7)}`,
      data: {},
    });
    const got = await sh(
      `git fetch --quiet origin ${input.branch} && git checkout --quiet ${input.sha}`,
      cwd,
      ctx,
      lines,
      300,
    );
    if (got !== 0) throw new Error(`could not check out ${input.sha}: ${tail(lines, 5)}`);
    const command = input.command ?? checkCommand(cwd);
    if (!command) {
      return {
        done: "CHECKS: pass\nNo check command for this repo (no package.json scripts, Cargo.toml, mix.exs, bb.edn, build.zig, go.mod, or pyproject.toml).",
        next: "",
        blockers: "",
        decisions: "nothing to run",
        snippet: "",
        attention: [],
      };
    }
    ctx.emit({ type: "status", text: command, data: {} });
    const start = lines.length;
    const code = await sh(command, cwd, ctx, lines, input.timeout_s);
    const out = lines.slice(start);
    // A command killed by a signal (the worker stopping, a timeout, the OS) says nothing about
    // the code; that is a job error to retry, not a verdict to record.
    if (ctx.signal.aborted || code >= 128) {
      throw new Error(
        `checks did not finish: \`${command}\` ended with code ${code}: ${tail(out, 5)}`,
      );
    }
    const verdict = code === 0 ? "pass" : "fail";
    return {
      done: `CHECKS: ${verdict}\n\`${command}\` exited ${code} on ${input.sha.slice(0, 7)}.`,
      next: code === 0 ? "" : "Fix the failing checks on the branch.",
      blockers: code === 0 ? "" : tail(out, 25),
      decisions: "",
      snippet: tail(out, 3),
      attention: [],
    };
  },
};
