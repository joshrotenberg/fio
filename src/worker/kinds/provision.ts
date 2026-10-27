import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { JobReportInput } from "../../shared/jobs.ts";
import {
  detectToolchains,
  installedToolchains,
  missingToolchains,
  type Toolchain,
} from "../toolchains.ts";
import { hermeticEnv } from "./claude-code.ts";
import type { JobKind, KindContext } from "./types.ts";

const Input = z.object({
  repo: z.string().optional().describe("owner/name whose files say what is needed"),
  tools: z.array(z.string()).optional().describe("explicit tools, as name or name@version"),
  /** Report what would be installed without installing. */
  dry: z.boolean().default(false),
});

export type Installer = (t: Toolchain, ctx: KindContext) => Promise<void>;

/** `mise use -g tool@version`, streaming its output as progress. */
export const miseInstall: Installer = (t, ctx) =>
  new Promise((resolve, reject) => {
    const spec = t.version ? `${t.tool}@${t.version}` : `${t.tool}@latest`;
    const child = spawn("mise", ["use", "-g", "-y", spec], {
      env: { ...hermeticEnv(), ...ctx.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    ctx.signal.addEventListener("abort", () => child.kill());
    const lines: string[] = [];
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => {
        lines.push(line);
        ctx.emit({ type: "progress", text: line, data: { tool: t.tool } });
      });
    }
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`mise use ${spec} exited ${code}: ${lines.slice(-5).join(" | ")}`)),
    );
  });

export function parseToolSpec(s: string): Toolchain {
  const [tool, version] = s.split("@");
  return tool && version ? { tool, version } : { tool: tool ?? s };
}

/**
 * Install what a repo or a list needs, through mise. Idempotent: present tools are left
 * alone. The report names installed, present, and failed tools, so a worker's declaration
 * can be refreshed and placement can see what changed.
 */
export function provisionKind(
  deps: { install?: Installer; installed?: () => Promise<string[]> } = {},
): JobKind {
  const install = deps.install ?? miseInstall;
  const installed = deps.installed ?? (() => installedToolchains());
  return {
    name: "provision",
    needs: (input) => {
      const p = Input.safeParse(input);
      return p.success && p.data.repo ? { repos: [p.data.repo] } : {};
    },
    async run(raw, ctx): Promise<JobReportInput> {
      const input = Input.parse(raw);
      const wanted: Toolchain[] = [
        ...(input.repo ? detectToolchains(ctx.repoPath(input.repo)) : []),
        ...(input.tools ?? []).map(parseToolSpec),
      ];
      const have = await installed();
      const missing = missingToolchains(wanted, have);
      const present = wanted.filter((t) => have.includes(t.tool)).map((t) => t.tool);
      ctx.emit({
        type: "status",
        text: `needs ${wanted.map((t) => t.tool).join(", ") || "nothing"}; missing ${missing.map((t) => t.tool).join(", ") || "nothing"}`,
        data: {},
      });
      const done: string[] = [];
      const failed: string[] = [];
      if (!input.dry) {
        if (missing.length && !have.includes("mise")) {
          throw new Error(
            `missing ${missing.map((t) => t.tool).join(", ")} and mise is not installed to provision them (scripts/provision-worker.sh)`,
          );
        }
        for (const t of missing) {
          try {
            await install(t, ctx);
            done.push(t.version ? `${t.tool}@${t.version}` : t.tool);
          } catch (e) {
            failed.push(`${t.tool}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
      const report: JobReportInput = {
        done: input.dry
          ? `Dry run. Present: ${present.join(", ") || "none"}. Would install: ${missing.map((t) => t.tool).join(", ") || "nothing"}.`
          : `Installed ${done.join(", ") || "nothing"}; present ${present.join(", ") || "none"}.`,
        next: failed.length ? "Fix the failed installs and run provision again." : "",
        blockers: failed.join("\n"),
        decisions: "",
        snippet: wanted.map((t) => (t.version ? `${t.tool}@${t.version}` : t.tool)).join(" "),
        attention: [],
      };
      if (failed.length)
        throw Object.assign(new Error(`provision failed: ${failed.join("; ")}`), { report });
      return report;
    },
  };
}

export const provision = provisionKind();
