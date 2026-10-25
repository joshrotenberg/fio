import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { messageText } from "../../shared/schema.ts";
import type {
  JsonRequest,
  Provider,
  ProviderMessage,
  StreamEvent,
  StreamRequest,
  ToolSpec,
  Usage,
} from "./types.ts";
import { ProviderError } from "./types.ts";

/** Run `claude` with these arguments, writing `stdin` to it; resolves with its output. */
export type Exec = (
  args: string[],
  cwd?: string,
  signal?: AbortSignal,
  stdin?: string,
) => Promise<{ stdout: string; stderr: string; code: number }>;

/**
 * The system prompt in a file for `--system-prompt-file`, removed by `done`. The conversation
 * goes to `claude -p` on stdin. Neither rides on the command line, where Linux caps a single
 * argument at 128 KiB (spawn E2BIG) and a long conversation or a big dashboard crosses it.
 */
function systemFile(system: string): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fio-claude-"));
  const path = join(dir, "system.md");
  writeFileSync(path, system);
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** What one turn with tools asks the model for: text for the person, and calls to make. */
const Turn = z.object({
  text: z.string().describe("What to say to the person now; empty when only calling tools."),
  tool_calls: z
    .array(z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) }))
    .describe("Tools to call before answering further; empty when the answer is complete."),
});

/**
 * `claude -p` as a transport, for a Claude subscription without an API key. It has no
 * message array, so the conversation is rendered into the prompt. Its own tools are off;
 * fio's tools work through a structured turn (text plus tool calls as JSON), with the calls
 * run by the capo and their results rendered into the next prompt. Without tools, text
 * streams as it is generated.
 */
export class ClaudeCodeProvider implements Provider {
  readonly id = "claude-code";
  readonly model: string;
  readonly capabilities = { tools: true, json: true };
  private cwd?: string;
  private exec: Exec;
  private command: string;

  constructor(o: { model?: string; cwd?: string; exec?: Exec; command?: string } = {}) {
    this.model = o.model ?? "sonnet";
    this.cwd = o.cwd;
    this.exec = o.exec ?? run;
    this.command = o.command ?? "claude";
  }

  /** The flags every call shares; the prompt comes on stdin and the system prompt from a file. */
  private baseArgs(systemPath: string): string[] {
    return [
      "-p",
      "--model",
      this.model,
      "--system-prompt-file",
      systemPath,
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    if (req.tools?.length && !req.bridge) {
      yield* this.toolTurn(req, req.tools);
      return;
    }
    // Cancelled before the process starts: the abort event has already fired.
    if (req.signal?.aborted) {
      yield { type: "done", stop: "end", usage: { input_tokens: 0, output_tokens: 0 } };
      return;
    }
    const input = conversationInput(req.messages);
    const native = Boolean(req.tools?.length && req.bridge);
    const sys = systemFile(req.system);
    const args = [
      ...this.baseArgs(sys.path),
      ...input.args,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(native ? nativeToolArgs(req.bridge as { url: string; token: string }) : []),
    ];
    const child = spawn(this.command, args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
    // A process that exits before reading its stdin must not take the server down with EPIPE.
    child.stdin.on("error", () => {});
    child.stdin.end(input.stdin);
    child.on("close", sys.done);
    child.on("error", sys.done);
    req.signal?.addEventListener("abort", () => child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let error: string | null = null;
    let usage: Usage = { input_tokens: 0, output_tokens: 0 };
    const lines = createInterface({ input: child.stdout });
    let spawnError: string | null = null;
    const closed = new Promise<number>((resolve) => {
      child.on("close", (code) => resolve(code ?? 1));
      // A missing or unlaunchable executable emits error, and close may not follow.
      child.on("error", (e) => {
        spawnError = e.message;
        resolve(1);
      });
    });
    const pending = new Map<string, { name: string; input: Record<string, unknown> }>();
    for await (const line of lines) {
      let e: {
        type?: string;
        is_error?: boolean;
        result?: string;
        usage?: { input_tokens?: number; output_tokens?: number };
        event?: { type?: string; delta?: { type?: string; text?: string } };
        message?: { content?: unknown };
      };
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "stream_event" && e.event?.type === "content_block_delta") {
        if (e.event.delta?.type === "text_delta" && e.event.delta.text) {
          yield { type: "text", text: e.event.delta.text };
        }
      } else if (native && (e.type === "assistant" || e.type === "user")) {
        for (const ev of nativeToolEvents(e.type, e.message?.content, pending)) yield ev;
      } else if (e.type === "result") {
        if (e.is_error) error = e.result ?? "claude failed";
        usage = {
          input_tokens: e.usage?.input_tokens ?? 0,
          output_tokens: e.usage?.output_tokens ?? 0,
        };
      }
    }
    const code = await closed;
    if (spawnError) throw new ProviderError(this.id, spawnError);
    if (error) throw new ProviderError(this.id, error);
    if (code !== 0 && !req.signal?.aborted) {
      throw new ProviderError(this.id, stderr.trim().slice(-500) || `claude exited ${code}`);
    }
    yield { type: "done", stop: "end", usage };
  }

  /** One turn with tools: a structured answer, then the calls as events for the capo to run. */
  private async *toolTurn(req: StreamRequest, tools: ToolSpec[]): AsyncIterable<StreamEvent> {
    const system = `${req.system}\n\n${renderTools(tools)}`;
    const prompt = renderConversation(req.messages);
    const { data, usage } = await this.structured(
      { system, prompt, signal: req.signal },
      Turn,
      conversationInput(req.messages),
    );
    if (data.text) yield { type: "text", text: data.text };
    for (const call of data.tool_calls) {
      yield {
        type: "tool_call",
        id: `cc-${randomUUID().slice(0, 8)}`,
        name: call.name,
        input: call.input,
      };
    }
    yield { type: "done", stop: data.tool_calls.length ? "tool_calls" : "end", usage };
  }

  async json<T>(req: JsonRequest, schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }> {
    return this.structured(req, schema, { args: [], stdin: req.prompt });
  }

  private async structured<T>(
    req: JsonRequest,
    schema: z.ZodType<T>,
    input: { args: string[]; stdin: string },
  ): Promise<{ data: T; usage: Usage }> {
    const sys = systemFile(req.system);
    const args = [
      ...this.baseArgs(sys.path),
      ...input.args,
      "--output-format",
      "json",
      "--json-schema",
      // claude --json-schema validates against draft-07; zod defaults to 2020-12.
      JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" })),
    ];
    const { stdout, stderr, code } = await this.exec(
      args,
      this.cwd,
      req.signal,
      input.stdin,
    ).finally(sys.done);
    let res: {
      is_error?: boolean;
      result?: string;
      structured_output?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    try {
      res = JSON.parse(stdout);
    } catch {
      throw new ProviderError(this.id, (stderr || stdout).trim().slice(-500) || `exited ${code}`);
    }
    if (code !== 0 || res.is_error)
      throw new ProviderError(this.id, res.result ?? `exited ${code}`);
    const parsed = schema.safeParse(res.structured_output);
    if (!parsed.success)
      throw new ProviderError(this.id, `invalid output: ${parsed.error.message}`);
    return {
      data: parsed.data,
      usage: {
        input_tokens: res.usage?.input_tokens ?? 0,
        output_tokens: res.usage?.output_tokens ?? 0,
      },
    };
  }
}

const RESULT_IN_PROMPT = 6000;

/**
 * The transcript as text, so one `claude -p` call sees the whole thread: what was said,
 * which tools fio called with what input, and what came back.
 */
const MCP_PREFIX = "mcp__fio__";

/** The flags that give `claude -p` this turn's tools through the bridge, and nothing else. */
export function nativeToolArgs(bridge: { url: string; token: string }): string[] {
  const config = {
    mcpServers: {
      fio: {
        command: process.execPath,
        args: [new URL("./mcp-bridge.ts", import.meta.url).pathname],
        env: { FIO_TURN_URL: bridge.url, FIO_TOKEN: bridge.token },
      },
    },
  };
  return ["--mcp-config", JSON.stringify(config), "--allowedTools", `${MCP_PREFIX}*`];
}

/**
 * Native tool use shows up in stream-json as tool_use blocks on assistant messages and
 * tool_result blocks on user messages. Pair them into tool_done events for the capo.
 */
export function nativeToolEvents(
  role: string,
  content: unknown,
  pending: Map<string, { name: string; input: Record<string, unknown> }>,
): StreamEvent[] {
  const out: StreamEvent[] = [];
  if (!Array.isArray(content)) return out;
  for (const block of content as Record<string, unknown>[]) {
    if (
      role === "assistant" &&
      block.type === "tool_use" &&
      typeof block.name === "string" &&
      block.name.startsWith(MCP_PREFIX)
    ) {
      pending.set(String(block.id), {
        name: block.name.slice(MCP_PREFIX.length),
        input: (block.input as Record<string, unknown>) ?? {},
      });
    } else if (role === "user" && block.type === "tool_result") {
      const call = pending.get(String(block.tool_use_id));
      if (!call) continue;
      pending.delete(String(block.tool_use_id));
      const c = block.content;
      const text =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c
                .map((x) =>
                  x && typeof x === "object" && "text" in x
                    ? String((x as { text: unknown }).text)
                    : "",
                )
                .join("")
            : "";
      out.push({
        type: "tool_done",
        id: String(block.tool_use_id),
        name: call.name,
        input: call.input,
        content: text,
        is_error: Boolean(block.is_error),
      });
    }
  }
  return out;
}

export function renderConversation(messages: ProviderMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const text = messageText(m).trim();
    const who = m.role === "user" ? "User" : "fio";
    if (text) lines.push(`${who}: ${text}`);
    for (const p of m.parts) {
      if (p.type === "tool_call") {
        lines.push(`fio called ${p.name} with ${JSON.stringify(p.input)}`);
      } else if (p.type === "document") {
        lines.push(`${who} attached document ${p.name}:\n${p.data}`);
      } else if (p.type === "tool_result") {
        const body =
          p.content.length > RESULT_IN_PROMPT
            ? `${p.content.slice(0, RESULT_IN_PROMPT)}\n(truncated)`
            : p.content;
        lines.push(`${p.is_error ? "Error from" : "Result of"} ${p.name}:\n${body}`);
      }
    }
  }
  const last = messages.at(-1);
  if (last?.role !== "user") lines.push("User: (continue)");
  return `${lines.join("\n\n")}\n\nfio:`;
}

/** JSON input carries actual image blocks, including on the structured tool path. */
export function conversationInput(messages: ProviderMessage[]): { args: string[]; stdin: string } {
  const transcript = renderConversation(messages);
  const images = messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      p.type === "image"
        ? [
            { type: "text", text: `${m.role} attached image: ${p.name}` },
            { type: "image", source: { type: "base64", media_type: p.media_type, data: p.data } },
          ]
        : [],
    ),
  );
  if (!images.length) return { args: [], stdin: transcript };
  return {
    args: ["--input-format", "stream-json"],
    stdin: `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: transcript }, ...images] }, parent_tool_use_id: null })}\n`,
  };
}

/** The tool catalog for the system prompt, with each input schema. */
export function renderTools(tools: ToolSpec[]): string {
  const list = tools
    .map((t) => `- ${t.name}: ${t.description}\n  input schema: ${JSON.stringify(t.input_schema)}`)
    .join("\n");
  return [
    "fio gives you the tools listed below; they are the only tools in this conversation, and the",
    "harness's own tools are off, so ignore any notice that tools are unavailable. Call them by",
    "name in tool_calls. Answer every turn as JSON with two fields: text (what to say now, or empty)",
    "and tool_calls (a list of {name, input}; empty when the answer is complete). When you need",
    "information or an action, put the calls in tool_calls and keep text short or empty; the results",
    "come back in the next turn as 'Result of <name>'. Call several tools in one turn when they do",
    "not depend on each other. Never invent a result.",
    "",
    "Tools:",
    list,
  ].join("\n");
}

const run: Exec = (args, cwd, signal, stdin = "") => {
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    const child = spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    signal?.addEventListener("abort", () => child.kill());
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
};
