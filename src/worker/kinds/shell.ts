import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { JobReportInput } from "../../shared/jobs.ts";
import { hermeticEnv } from "./claude-code.ts";
import { type JobKind, tail } from "./types.ts";

const Input = z.object({
  repo: z.string().optional().describe("owner/name to run in; the worker's cwd when absent"),
  command: z.string().min(1),
  timeout_s: z.number().int().min(1).max(3600).default(900),
});

/** Run one command, streaming its output. Done when it exits 0. */
export const shell: JobKind = {
  name: "shell",
  needs: (input) => {
    const p = Input.safeParse(input);
    return p.success && p.data.repo ? { repos: [p.data.repo] } : {};
  },
  async run(raw, ctx): Promise<JobReportInput> {
    const input = Input.parse(raw);
    const cwd = input.repo ? ctx.repoPath(input.repo) : process.cwd();
    ctx.emit({ type: "status", text: `running in ${cwd}`, data: { command: input.command } });
    const child = spawn("sh", ["-c", input.command], {
      cwd,
      env: { ...hermeticEnv(), ...ctx.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    const timer = setTimeout(() => child.kill(), input.timeout_s * 1000);
    ctx.signal.addEventListener("abort", () => child.kill());
    const read = async (stream: NodeJS.ReadableStream, from: string) => {
      for await (const line of createInterface({ input: stream })) {
        lines.push(line);
        ctx.emit({ type: "progress", text: line, data: { from } });
      }
    };
    const code: number = await new Promise((resolve) => {
      Promise.all([read(child.stdout, "stdout"), read(child.stderr, "stderr")]).then(() => {});
      child.on("close", (c) => resolve(c ?? 1));
    });
    clearTimeout(timer);
    if (code !== 0) throw new Error(`exit ${code}: ${tail(lines, 20)}`);
    return {
      done: `\`${input.command}\` exited 0 with ${lines.length} lines of output.`,
      next: "",
      blockers: "",
      decisions: "",
      snippet: tail(lines, 5),
      attention: [],
    };
  },
};
