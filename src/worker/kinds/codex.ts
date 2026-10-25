import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { modelFor, profileOf } from "../../server/profiles.ts";
import { JobReport } from "../../shared/jobs.ts";
import { hermeticEnv } from "./claude-code.ts";
import type { JobKind, KindContext } from "./types.ts";

const Input = z.object({
  repo: z.string().describe("owner/name of the checkout to work in"),
  prompt: z.string().min(1),
  model: z.string().optional(),
  /** Extra flags for codex exec. The default drops codex's own sandbox: the job's worktree is the isolation, and gh, git push and the worktree's shared git metadata all need to work. */
  args: z.array(z.string()).optional(),
});

const schema = z.toJSONSchema(JobReport, { target: "draft-7" });

/** The model and reasoning-effort flags a job's profile means for codex. */
export function profileArgs(input: { model?: string; profile?: unknown }): string[] {
  const profile = profileOf(input as Record<string, unknown>);
  const model = input.model ?? modelFor("codex", profile);
  return [
    ...(model ? ["-m", model] : []),
    ...(profile?.effort ? ["-c", `model_reasoning_effort="${profile.effort}"`] : []),
  ];
}

/** One JSONL event from `codex exec --json`, reduced to what the panel shows. */
export function codexEvent(
  line: string,
): { progress?: string; text?: string; usage?: Record<string, number> } | null {
  let e: {
    type?: string;
    item?: { type?: string; text?: string; command?: string; path?: string; message?: string };
    usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
  };
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (e.type === "item.completed" && e.item) {
    switch (e.item.type) {
      case "agent_message":
        return { text: e.item.text ?? "" };
      case "command_execution":
        return { progress: `shell ${(e.item.command ?? "").slice(0, 120)}` };
      case "file_change":
        return { progress: `edit ${e.item.path ?? ""}` };
      case "error":
        return { progress: `error ${(e.item.message ?? "").slice(0, 200)}` };
      default:
        return e.item.type ? { progress: e.item.type } : null;
    }
  }
  if (e.type === "turn.completed" && e.usage) {
    return {
      usage: {
        input_tokens: e.usage.input_tokens ?? 0,
        output_tokens: e.usage.output_tokens ?? 0,
        cached_input_tokens: e.usage.cached_input_tokens ?? 0,
      },
    };
  }
  return null;
}

/**
 * A CODEX_HOME holding only the auth file, linked to the real one so refreshed tokens stay in
 * sync. Codex reads its global AGENTS.md from CODEX_HOME even with user config ignored, so a
 * private home is what keeps the person's instructions out of a job.
 */
export function hermeticCodexHome(dataDir: string): string {
  const home = join(dataDir, "codex-home");
  mkdirSync(home, { recursive: true });
  const auth = join(home, "auth.json");
  const real = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
  if (!existsSync(auth) && existsSync(real)) symlinkSync(real, auth);
  return home;
}

/**
 * `codex exec` in a repo checkout. Hermetic: an allowlisted environment, a private
 * CODEX_HOME with only the auth file, no user config or rules files, no session persisted,
 * an explicit sandbox. The report comes back as the last message against the JobReport
 * schema.
 */
export const codex: JobKind = {
  name: "codex",
  needs: (input) => {
    const p = Input.safeParse(input);
    return { credentials: ["codex"], ...(p.success ? { repos: [p.data.repo] } : {}) };
  },
  async run(raw, ctx: KindContext) {
    const input = Input.parse(raw);
    const cwd = ctx.repoPath(input.repo);
    const dir = mkdtempSync(join(tmpdir(), "fio-codex-"));
    const schemaFile = join(dir, "schema.json");
    const lastFile = join(dir, "last.json");
    writeFileSync(schemaFile, JSON.stringify(schema));
    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-C",
      cwd,
      "--output-schema",
      schemaFile,
      "-o",
      lastFile,
      ...profileArgs(raw as { model?: string; profile?: unknown }),
      ...(input.args ??
        process.env.FIO_CODEX_ARGS?.split(" ").filter(Boolean) ?? [
          "--dangerously-bypass-approvals-and-sandbox",
        ]),
      // `-` reads the prompt from stdin, so its size is not bound by the argument limit.
      "-",
    ];
    const flags = profileArgs(raw as { model?: string; profile?: unknown });
    ctx.emit({
      type: "status",
      text: `codex in ${cwd}${flags.length ? ` (${flags.join(" ")})` : ""}`,
      data: {},
    });
    const child = spawn("codex", args, {
      cwd,
      env: { ...hermeticEnv(), ...ctx.env, CODEX_HOME: hermeticCodexHome(ctx.dataDir) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      `${ctx.rules}\n\nYou are a worker for fio, a development agent, running on the codex harness. Do the task in this repository and finish with the report in the required JSON shape.\n\n${input.prompt}`,
    );
    ctx.signal.addEventListener("abort", () => child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let last = "";
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const ev = codexEvent(line);
        if (!ev) continue;
        if (ev.progress) ctx.emit({ type: "progress", text: ev.progress, data: {} });
        if (ev.text) {
          last = ev.text;
          ctx.emit({ type: "text", text: ev.text.slice(0, 2000), data: {} });
        }
        if (ev.usage) {
          ctx.emit({
            type: "usage",
            text: "",
            data: { provider: "codex", model: input.model ?? "default", ...ev.usage },
          });
        }
      }
      const code: number = await new Promise((resolve) =>
        child.on("close", (c) => resolve(c ?? 1)),
      );
      let final = last;
      try {
        final = readFileSync(lastFile, "utf8");
      } catch {}
      if (code !== 0 && !final.trim()) {
        throw new Error(
          stderr
            .split("\n")
            .filter((l) => !l.includes("rmcp::"))
            .join("\n")
            .trim()
            .slice(-800) || `codex exited ${code}`,
        );
      }
      const parsed = JobReport.safeParse(tryJson(final));
      if (parsed.success) return parsed.data;
      return {
        done: final.slice(0, 4000),
        next: "",
        blockers: "",
        decisions: "report was not in the expected shape; the raw reply is in done",
        snippet: "",
        attention: [],
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
