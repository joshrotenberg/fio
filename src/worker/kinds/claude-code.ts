import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { modelFor, profileOf } from "../../server/profiles.ts";
import { JobReport } from "../../shared/jobs.ts";
import type { JobKind } from "./types.ts";

const Input = z.object({
  repo: z.string().describe("owner/name of the checkout to work in"),
  prompt: z.string().min(1),
  model: z.string().optional(),
  /** Extra flags for claude; the default lets it edit and run commands unattended. */
  args: z.array(z.string()).optional(),
});

/** The model and effort flags a job's profile means for claude; an explicit model wins. */
export function profileArgs(input: { model?: string; profile?: unknown }): string[] {
  const profile = profileOf(input as Record<string, unknown>);
  const model = input.model ?? modelFor("claude-code", profile);
  return [
    ...(model ? ["--model", model] : []),
    ...(profile?.effort ? ["--effort", profile.effort] : []),
  ];
}

const SYSTEM = [
  "You are a worker for fio, a development agent. Do the task in this repository, running",
  "checks as the repo's own docs describe, and commit on a branch with a draft pull request when",
  "the task calls for code changes. When you finish, report in the required JSON shape: done",
  "(what changed, with commit or PR links), next, blockers, decisions, snippet (one line worth",
  "showing), and attention (questions, approvals, or choices the person must answer; empty when",
  "none; set recommended to one of an item's options, word for word, when you recommend it, else null).",
  "No em dashes.",
].join(" ");

const schema = z.toJSONSchema(JobReport, { target: "draft-7" });

/**
 * Hermetic context: the subprocess sees only what the platform needs and what fio gives it.
 * The environment is rebuilt from a short allowlist (no ambient variables from the worker's
 * shell or a parent agent), user and local settings are not loaded (no personal hooks, MCP
 * servers, or memory), and only the repo's own project settings apply. FIO_CLAUDE_SETTINGS
 * changes the setting sources; FIO_CLAUDE_ARGS replaces the permission flags.
 */
const ENV_KEEP = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL", "TZ", "SHELL"];

export function hermeticEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEEP) if (base[k]) env[k] = base[k];
  for (const [k, v] of Object.entries(base)) if (k.startsWith("FIO_JOB_") && v) env[k.slice(8)] = v;
  return env;
}

/**
 * `claude -p` in a repo checkout: the harness does the work, and the report comes back as
 * structured output. Text and tool use stream to the panel as it goes. The prompt goes on
 * stdin and the system text through a file, so neither is bound by the argument size limit.
 */
export const claudeCode: JobKind = {
  name: "claude-code",
  needs: (input) => {
    const p = Input.safeParse(input);
    return { credentials: ["claude"], ...(p.success ? { repos: [p.data.repo] } : {}) };
  },
  async run(raw, ctx) {
    const input = Input.parse(raw);
    const cwd = ctx.repoPath(input.repo);
    const dir = mkdtempSync(join(tmpdir(), "fio-claude-"));
    const systemFile = join(dir, "system.md");
    writeFileSync(
      systemFile,
      `${ctx.rules}\n\n${SYSTEM} You are running on the claude-code harness.`,
    );
    const args = [
      "-p",
      "--append-system-prompt-file",
      systemFile,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--json-schema",
      JSON.stringify(schema),
      "--strict-mcp-config",
      "--no-session-persistence",
      "--setting-sources",
      process.env.FIO_CLAUDE_SETTINGS ?? "project",
      ...profileArgs(raw as { model?: string; profile?: unknown }),
      ...(input.args ??
        process.env.FIO_CLAUDE_ARGS?.split(" ").filter(Boolean) ?? [
          "--dangerously-skip-permissions",
        ]),
    ];
    const flags = profileArgs(raw as { model?: string; profile?: unknown });
    ctx.emit({
      type: "status",
      text: `claude in ${cwd}${flags.length ? ` (${flags.join(" ")})` : ""}`,
      data: {},
    });
    const child = spawn("claude", args, {
      cwd,
      env: { ...hermeticEnv(), ...ctx.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("close", () => rmSync(dir, { recursive: true, force: true }));
    child.on("error", () => rmSync(dir, { recursive: true, force: true }));
    child.stdin.on("error", () => {});
    child.stdin.end(input.prompt);
    ctx.signal.addEventListener("abort", () => child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let result: { is_error?: boolean; result?: string; structured_output?: unknown } | null = null;
    let text = "";
    const flush = () => {
      if (text.trim()) ctx.emit({ type: "text", text, data: {} });
      text = "";
    };
    for await (const line of createInterface({ input: child.stdout })) {
      let e: {
        type?: string;
        event?: { type?: string; delta?: { type?: string; text?: string } };
        message?: { content?: { type: string; name?: string; input?: unknown }[] };
        is_error?: boolean;
        result?: string;
        structured_output?: unknown;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "stream_event" && e.event?.type === "content_block_delta") {
        if (e.event.delta?.type === "text_delta" && e.event.delta.text) {
          text += e.event.delta.text;
          if (text.length > 400) flush();
        }
      } else if (e.type === "assistant") {
        flush();
        for (const block of e.message?.content ?? []) {
          if (block.type === "tool_use") {
            ctx.emit({
              type: "progress",
              text: `${block.name} ${summarize(block.input)}`,
              data: { tool: block.name },
            });
          }
        }
      } else if (e.type === "result") {
        flush();
        result = e;
        if (e.usage) {
          ctx.emit({
            type: "usage",
            text: "",
            data: {
              provider: "claude-code",
              model:
                input.model ??
                modelFor("claude-code", profileOf(raw as Record<string, unknown>)) ??
                "default",
              input_tokens: e.usage.input_tokens ?? 0,
              output_tokens: e.usage.output_tokens ?? 0,
              // Claude reports cached input apart from input_tokens; the lane report counts both.
              cache_read_input_tokens: e.usage.cache_read_input_tokens ?? 0,
              cache_creation_input_tokens: e.usage.cache_creation_input_tokens ?? 0,
            },
          });
        }
      }
    }
    const code: number = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
    if (!result)
      throw new Error(stderr.trim().slice(-800) || `claude exited ${code} with no result`);
    if (result.is_error) throw new Error(result.result ?? "claude failed");
    const parsed = JobReport.safeParse(result.structured_output ?? tryJson(result.result));
    if (parsed.success) return parsed.data;
    return {
      done: (result.result ?? "").slice(0, 4000),
      next: "",
      blockers: "",
      decisions: "report was not in the expected shape; the raw reply is in done",
      snippet: "",
      attention: [],
    };
  },
};

function summarize(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  const v = o.command ?? o.file_path ?? o.pattern ?? o.path ?? o.query ?? "";
  return String(v).slice(0, 120);
}

function tryJson(s: string | undefined): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
