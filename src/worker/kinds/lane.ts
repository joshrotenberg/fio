import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { z } from "zod";
import { JobReport, type JobReportInput } from "../../shared/jobs.ts";
import { hermeticEnv } from "./claude-code.ts";
import { codexEvent, hermeticCodexHome } from "./codex.ts";
import type { JobKind, KindContext } from "./types.ts";

/**
 * A resident lane (#134): one resumed session per repo that drains the repo's lane jobs, a
 * batch of up to three items at a time, in one worktree kept between batches. The session
 * rolls on its token budget, item count, idle time, or a failure; a healthy roll writes what
 * the session learned into the repo profile, and the next session starts from that profile on
 * the other harness. Reviews and checks are not lane work: they stay cold.
 */

export type Harness = "claude-code" | "codex";

const Item = z.object({
  work_id: z.string().optional(),
  action: z.string(),
  number: z.number().int(),
  title: z.string().default(""),
  url: z.string().default(""),
  prompt: z.string().min(1),
});
const Input = z.object({ repo: z.string(), items: z.array(Item).min(1) });
export type LaneItem = z.infer<typeof Item>;

/** What a batch answers: the plan, and one report per item. */
export const BatchReport = z.object({
  plan: z
    .string()
    .describe("What you did in what order, and why: together, in sequence, or skipped."),
  items: z.array(JobReport.extend({ number: z.number().int(), action: z.string() })),
});
export type BatchReport = z.infer<typeof BatchReport>;

const ProfileAnswer = z.object({
  profile: z.string().describe("The full updated profile, Markdown, under 80 lines."),
});

/** The lane's session as the worker remembers it between batches, in its data dir. */
export type LaneState = {
  harness: Harness;
  session: string | null;
  /** Items done in this session. */
  items: number;
  /** The session's context size after its last turn. */
  context_tokens: number;
  started_at: number;
  last_at: number;
  failed: boolean;
  /** Sessions this lane has rolled through. */
  roll: number;
};

export type Limits = { tokens: number; items: number; idleMs: number };

export const limitsFrom = (env: NodeJS.ProcessEnv = process.env): Limits => ({
  tokens: Number(env.FIO_LANE_TOKENS ?? 60_000),
  items: Number(env.FIO_LANE_ITEMS ?? 8),
  idleMs: Number(env.FIO_LANE_IDLE_MINUTES ?? 120) * 60_000,
});

/**
 * Why the session should roll before the next batch, or null to keep it. The token budget
 * applies to Claude only: Claude's figure is the context after the last call, while Codex
 * reports usage per turn summed over its model calls, which measures work done rather than
 * context size, so a Codex session rolls on items, idle time and failure.
 */
export function rollReason(s: LaneState, now: number, l: Limits): string | null {
  if (!s.session) return null;
  if (s.failed) return "the last batch failed";
  if (s.harness === "claude-code" && s.context_tokens >= l.tokens)
    return `context ${s.context_tokens} tokens`;
  if (s.items >= l.items) return `${s.items} items done`;
  if (now - s.last_at >= l.idleMs) return `idle ${Math.round((now - s.last_at) / 60_000)} min`;
  return null;
}

export const otherHarness = (h: Harness): Harness =>
  h === "claude-code" ? "codex" : "claude-code";

/** One turn of a session: send a prompt, resuming when a session is given. */
export type Turn = {
  cwd: string;
  prompt: string;
  /** The session to resume; a new session when null. */
  session: string | null;
  /** System text for a new session (rules and the lane's role); ignored on resume. */
  system: string;
  schema: unknown;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  emit: KindContext["emit"];
  dataDir: string;
};
export type TurnResult = {
  session: string;
  structured: unknown;
  context_tokens: number;
};
export type Driver = (t: Turn) => Promise<TurnResult>;

/** Arguments for `claude -p`; the prompt goes on stdin. */
export function claudeArgs(t: { session: string | null; system: string; schemaJson: string }) {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    t.schemaJson,
    "--strict-mcp-config",
    "--setting-sources",
    process.env.FIO_CLAUDE_SETTINGS ?? "project",
    ...(process.env.FIO_CLAUDE_ARGS?.split(" ").filter(Boolean) ?? [
      "--dangerously-skip-permissions",
    ]),
    ...(t.session ? ["--resume", t.session] : ["--append-system-prompt", t.system]),
  ];
}

/** Arguments for `codex exec` or `codex exec resume`; the prompt goes on stdin (`-`). */
export function codexArgs(t: {
  session: string | null;
  cwd: string;
  schemaFile: string;
  lastFile: string;
}) {
  const common = [
    "--json",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--output-schema",
    t.schemaFile,
    "-o",
    t.lastFile,
    ...(process.env.FIO_CODEX_ARGS?.split(" ").filter(Boolean) ?? [
      "--dangerously-bypass-approvals-and-sandbox",
    ]),
  ];
  return t.session
    ? ["exec", "resume", t.session, ...common, "-"]
    : ["exec", ...common, "-C", t.cwd, "-"];
}

/** `claude -p`, keeping its session on disk so the next batch can resume it. */
export const claudeDriver: Driver = async (t) => {
  const child = spawn(
    "claude",
    claudeArgs({ session: t.session, system: t.system, schemaJson: JSON.stringify(t.schema) }),
    { cwd: t.cwd, env: t.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin.on("error", () => {});
  child.stdin.end(t.prompt);
  t.signal.addEventListener("abort", () => child.kill());
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  let session = t.session ?? "";
  let context = 0;
  let result: { is_error?: boolean; result?: string; structured_output?: unknown } | null = null;
  for await (const line of createInterface({ input: child.stdout })) {
    let e: {
      type?: string;
      session_id?: string;
      message?: {
        content?: { type: string; name?: string; input?: Record<string, unknown> }[];
        usage?: Record<string, number>;
      };
      is_error?: boolean;
      result?: string;
      structured_output?: unknown;
      usage?: Record<string, number>;
    };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.session_id) session = e.session_id;
    if (e.type === "assistant") {
      const u = e.message?.usage;
      // The context the next turn starts from: everything this call read, plus what it wrote.
      if (u)
        context =
          (u.input_tokens ?? 0) +
          (u.cache_read_input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0) +
          (u.output_tokens ?? 0);
      for (const block of e.message?.content ?? [])
        if (block.type === "tool_use")
          t.emit({
            type: "progress",
            text: `${block.name} ${String(block.input?.command ?? block.input?.file_path ?? "").slice(0, 120)}`,
            data: { tool: block.name },
          });
    } else if (e.type === "result") {
      result = e;
      if (e.usage)
        t.emit({
          type: "usage",
          text: "",
          data: {
            provider: "claude-code",
            model: "lane",
            input_tokens: e.usage.input_tokens ?? 0,
            output_tokens: e.usage.output_tokens ?? 0,
            cache_read_input_tokens: e.usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: e.usage.cache_creation_input_tokens ?? 0,
          },
        });
    }
  }
  const code: number = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
  if (!result) throw new Error(stderr.trim().slice(-800) || `claude exited ${code} with no result`);
  if (result.is_error) throw new Error(result.result ?? "claude failed");
  if (!session) throw new Error("claude reported no session id");
  return {
    session,
    structured: result.structured_output ?? tryJson(result.result),
    context_tokens: context,
  };
};

/** `codex exec`, with sessions kept in fio's private CODEX_HOME so the next batch resumes. */
export const codexDriver: Driver = async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fio-lane-codex-"));
  try {
    const schemaFile = join(dir, "schema.json");
    const lastFile = join(dir, "last.json");
    writeFileSync(schemaFile, JSON.stringify(t.schema));
    const prompt = t.session ? t.prompt : `${t.system}\n\n${t.prompt}`;
    const child = spawn(
      "codex",
      codexArgs({ session: t.session, cwd: t.cwd, schemaFile, lastFile }),
      {
        cwd: t.cwd,
        env: { ...t.env, CODEX_HOME: hermeticCodexHome(t.dataDir) },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
    t.signal.addEventListener("abort", () => child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let session = t.session ?? "";
    let context = 0;
    for await (const line of createInterface({ input: child.stdout })) {
      try {
        const raw = JSON.parse(line) as { type?: string; thread_id?: string };
        if (raw.type === "thread.started" && raw.thread_id) session = raw.thread_id;
      } catch {}
      const e = codexEvent(line);
      if (!e) continue;
      if (e.progress) t.emit({ type: "progress", text: e.progress, data: {} });
      if (e.usage) {
        context = (e.usage.input_tokens ?? 0) + (e.usage.output_tokens ?? 0);
        t.emit({
          type: "usage",
          text: "",
          data: { provider: "codex", model: "lane", ...e.usage },
        });
      }
    }
    const code: number = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
    if (!existsSync(lastFile))
      throw new Error(stderr.trim().slice(-800) || `codex exited ${code} with no answer`);
    if (!session) throw new Error("codex reported no session id");
    return {
      session,
      structured: tryJson(readFileSync(lastFile, "utf8")),
      context_tokens: context,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const ROLE = [
  "You are the resident fio worker for this repository. Unlike a one-off job, this session",
  "continues across batches of work on this repo, so what you learn about it (commands,",
  "conventions, which files conflict, what failed and why) carries into the next batch.",
  "Each batch lists up to three items. Decide whether to do them in sequence or together:",
  "items that touch the same files go in an order that avoids conflicts, or in one pull request",
  "when they belong together; say which in the plan. Before each item, fetch and start from a",
  "clean state (`git checkout --detach origin/<default branch>` and `git clean -fd`), unless",
  "the item works on an existing pull request branch. Answer in the required JSON shape: the",
  "plan, and one report per item with its number and action. No em dashes.",
].join(" ");

/** The text of one batch: the profile for a new session, then the items. */
export function batchPrompt(items: LaneItem[], profile: string | null): string {
  const parts: string[] = [];
  if (profile) parts.push(`What earlier sessions learned about this repo:\n\n${profile}`);
  parts.push(
    `This batch has ${items.length} item${items.length === 1 ? "" : "s"}:`,
    ...items.map(
      (it, i) =>
        `${i + 1}. ${it.action} #${it.number}${it.title ? ` ${it.title}` : ""}${it.url ? ` (${it.url})` : ""}\n\n${it.prompt}`,
    ),
  );
  return parts.join("\n\n");
}

export const PROFILE_PROMPT = [
  "This session is ending. Write the repo profile the next session will start from: what you",
  "learned that a fresh session would otherwise have to rediscover. Use these sections:",
  "Commands, Conventions, Hot files, Gotchas (each with the issue or PR it came from),",
  "Toolchain. Keep it under 80 lines. Merge with the current profile below, keeping what is",
  "still true and dropping what is not; lines a person wrote stay unless they are now wrong.",
].join(" ");

/** The batch's reports as one job report, the plan first. */
export function joinReports(b: BatchReport): JobReportInput {
  const lines = (pick: (r: BatchReport["items"][number]) => string) =>
    b.items
      .map((r) => [r, pick(r).trim()] as const)
      .filter(([, t]) => t)
      .map(([r, t]) => `- ${r.action} #${r.number}: ${t}`)
      .join("\n");
  return {
    done: [b.plan.trim(), lines((r) => r.done)].filter(Boolean).join("\n\n"),
    next: lines((r) => r.next),
    blockers: lines((r) => r.blockers),
    decisions: lines((r) => r.decisions),
    snippet: b.items.map((r) => r.snippet.trim()).find(Boolean) ?? "",
    attention: b.items.flatMap((r) => r.attention),
  };
}

const run = promisify(execFile);
export type Git = (cwd: string, args: string[]) => Promise<string>;
const realGit: Git = async (cwd, args) => (await run("git", ["-C", cwd, ...args])).stdout;

/** Back to a clean, detached default branch, keeping ignored build output warm. */
export async function resetWorktree(git: Git, cwd: string): Promise<string> {
  await git(cwd, ["fetch", "--quiet", "--prune", "origin"]);
  const head = (await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
  await git(cwd, ["checkout", "--quiet", "--force", "--detach", head]);
  await git(cwd, ["reset", "--quiet", "--hard", head]);
  await git(cwd, ["clean", "-fdq"]);
  return head.replace(/^origin\//, "");
}

const slug = (repo: string) => repo.replace(/[^\w.-]+/g, "__");

export function laneKind(
  deps: {
    drivers?: Record<Harness, Driver>;
    git?: Git;
    now?: () => number;
    limits?: Limits;
    firstHarness?: Harness;
  } = {},
): JobKind {
  const drivers = deps.drivers ?? { "claude-code": claudeDriver, codex: codexDriver };
  const git = deps.git ?? realGit;
  const now = deps.now ?? Date.now;
  return {
    name: "lane",
    worktreeKey: (input) => `lane-${slug(String(input.repo ?? ""))}`,
    keepWorktree: true,
    needs: (input) => {
      const p = Input.safeParse(input);
      return { credentials: ["gh"], ...(p.success ? { repos: [p.data.repo] } : {}) };
    },
    async run(raw, ctx) {
      const input = Input.parse(raw);
      const cwd = ctx.repoPath(input.repo);
      const dir = join(ctx.dataDir, "lanes");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${slug(input.repo)}.json`);
      const first =
        deps.firstHarness ??
        ((process.env.FIO_LANE_HARNESS as Harness | undefined) || "claude-code");
      let state: LaneState = existsSync(file)
        ? JSON.parse(readFileSync(file, "utf8"))
        : fresh(first, null, now());
      const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
      const env = { ...hermeticEnv(), ...ctx.env };
      const system = `${ctx.rules}\n\n${ROLE}`;
      const turn = (prompt: string, session: string | null, schema: unknown) =>
        drivers[state.harness]({
          cwd,
          prompt,
          session,
          system: `${system} You are running on the ${state.harness} harness.`,
          schema,
          env,
          signal: ctx.signal,
          emit: ctx.emit,
          dataDir: ctx.dataDir,
        });
      const profilePath = `/api/profiles/${input.repo}`;
      const readProfile = async () => {
        try {
          return (
            ((await ctx.capo?.("GET", profilePath)) as { text?: string } | undefined)?.text ?? null
          );
        } catch {
          return null;
        }
      };

      await resetWorktree(git, cwd);

      const reason = rollReason(state, now(), deps.limits ?? limitsFrom());
      if (reason) {
        // A healthy session hands what it learned to the next one through the profile.
        if (!state.failed && state.session) {
          try {
            const current = (await readProfile()) ?? "(none yet)";
            const answer = ProfileAnswer.parse(
              (
                await turn(
                  `${PROFILE_PROMPT}\n\nCurrent profile:\n\n${current}`,
                  state.session,
                  z.toJSONSchema(ProfileAnswer, { target: "draft-7" }),
                )
              ).structured,
            );
            await ctx.capo?.("PUT", profilePath, {
              text: answer.profile,
              source: `lane roll ${state.roll + 1} (${state.harness}, ${state.items} items, ${reason})`,
            });
          } catch (e) {
            ctx.emit({
              type: "status",
              text: `profile not written at roll: ${e instanceof Error ? e.message : e}`,
              data: {},
            });
          }
        }
        ctx.emit({
          type: "lane",
          text: `rolled: ${reason}`,
          data: { roll: state.roll + 1, from: state.harness, reason },
        });
        state = fresh(otherHarness(state.harness), state.roll + 1, now());
        save();
      }

      const profile = state.session ? null : await readProfile();
      ctx.emit({
        type: "status",
        text: `lane ${state.harness} ${state.session ? `resuming ${state.session.slice(0, 8)}` : "new session"}, ${input.items.length} item(s)`,
        data: {},
      });
      try {
        const res = await turn(
          batchPrompt(input.items, profile),
          state.session,
          z.toJSONSchema(BatchReport, { target: "draft-7" }),
        );
        const batch = BatchReport.parse(res.structured);
        state = {
          ...state,
          session: res.session,
          items: state.items + input.items.length,
          context_tokens: res.context_tokens,
          last_at: now(),
          failed: false,
        };
        save();
        ctx.emit({
          type: "lane",
          text: batch.plan.slice(0, 300),
          data: {
            harness: state.harness,
            session: state.session,
            roll: state.roll,
            items_in_session: state.items,
            context_tokens: state.context_tokens,
            reports: batch.items,
          },
        });
        return joinReports(batch);
      } catch (e) {
        state = { ...state, failed: true, last_at: now() };
        save();
        throw e;
      }
    },
  };
}

function fresh(harness: Harness, roll: number | null, at: number): LaneState {
  return {
    harness,
    session: null,
    items: 0,
    context_tokens: 0,
    started_at: at,
    last_at: at,
    failed: false,
    roll: roll ?? 0,
  };
}

function tryJson(s: string | undefined): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export const lane = laneKind();
