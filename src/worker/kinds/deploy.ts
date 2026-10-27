import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { JobReportInput } from "../../shared/jobs.ts";
import { hermeticEnv } from "./claude-code.ts";
import { type JobKind, type KindContext, tail } from "./types.ts";

const Input = z.object({
  repo: z.string().default("joshrotenberg/fio"),
  sprite: z.string().min(1),
  /** The merge that asked for the deploy; the checkout must contain it. */
  sha: z.string().default(""),
  reason: z.string().default(""),
  /** The newest merged pull request, recorded in the build so the capo can say where it came from. */
  pr: z.number().int().positive().optional(),
  /** Every pull request the deploy ships, for the report. */
  prs: z.array(z.number().int().positive()).default([]),
  /** The capo's own settings, so the new version keeps them. */
  env: z.record(z.string(), z.string()).default({}),
});

/** Run one command in the checkout, streaming its output; resolves with its exit code and lines. */
export type Exec = (
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv },
  ctx: KindContext,
) => Promise<{ code: number; lines: string[] }>;

export const spawnExec: Exec = (cmd, args, o, ctx) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"] });
    ctx.signal.addEventListener("abort", () => child.kill());
    const lines: string[] = [];
    for (const [stream, from] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      createInterface({ input: stream }).on("line", (line) => {
        lines.push(line);
        ctx.emit({ type: "progress", text: line, data: { from } });
      });
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, lines }));
  });

/**
 * Deploy fio to its Sprite from a fresh checkout of the default branch: `npm ci`, then
 * `scripts/deploy.sh`, which builds, uploads, installs, and rolls back when the new version
 * does not answer. Needs the sprite CLI, signed in, on the worker.
 */
export function deployKind(deps: { exec?: Exec } = {}): JobKind {
  const exec = deps.exec ?? spawnExec;
  return {
    name: "deploy",
    needs: (input) => {
      const p = Input.safeParse(input);
      return { credentials: ["sprite"], ...(p.success ? { repos: [p.data.repo] } : {}) };
    },
    async run(raw, ctx): Promise<JobReportInput> {
      const input = Input.parse(raw);
      const cwd = ctx.repoPath(input.repo);
      const env = {
        ...hermeticEnv(),
        ...ctx.env,
        ...input.env,
        ...(input.pr ? { FIO_DEPLOY_PR: String(input.pr) } : {}),
      };
      const step = async (cmd: string, args: string[]) => {
        ctx.emit({ type: "status", text: `${cmd} ${args.join(" ")}`, data: {} });
        const r = await exec(cmd, args, { cwd, env }, ctx);
        if (r.code !== 0)
          throw new Error(`${cmd} ${args.join(" ")} exited ${r.code}: ${tail(r.lines, 20)}`);
        return r.lines;
      };
      if (input.sha) {
        const r = await exec(
          "git",
          ["merge-base", "--is-ancestor", input.sha, "HEAD"],
          { cwd, env },
          ctx,
        );
        if (r.code !== 0) throw new Error(`the checkout does not contain ${input.sha.slice(0, 7)}`);
      }
      const head = (await step("git", ["rev-parse", "HEAD"]))[0]?.trim() ?? "";
      await step("npm", ["ci", "--no-audit", "--no-fund"]);
      const lines = await step("scripts/deploy.sh", [input.sprite]);
      const shipped = input.prs.length
        ? ` Shipped ${input.prs.map((n) => `${input.repo}#${n}`).join(", ")}.`
        : "";
      return {
        done: `Deployed ${input.repo} at ${head.slice(0, 7)} to the Sprite ${input.sprite}${input.reason ? ` (${input.reason})` : ""}.${shipped}`,
        next: "",
        blockers: "",
        decisions: "",
        snippet: tail(
          lines.filter((l) => l.startsWith("install:") || l.startsWith("deploy:")),
          3,
        ),
        attention: [],
      };
    },
  };
}

export const deploy = deployKind();
