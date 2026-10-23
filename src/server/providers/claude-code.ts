import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { messageText } from "../../shared/schema.ts";
import type {
  JsonRequest,
  Provider,
  ProviderMessage,
  StreamEvent,
  StreamRequest,
  Usage,
} from "./types.ts";
import { ProviderError } from "./types.ts";

/**
 * `claude -p` as a transport, for a Claude subscription without an API key. It has no
 * message array, so the conversation is rendered into the prompt, and its own tools are
 * off, so tool calls are not supported: the capo gets repo context in the system prompt
 * instead.
 */
export class ClaudeCodeProvider implements Provider {
  readonly id = "claude-code";
  readonly model: string;
  readonly capabilities = { tools: false, json: true };
  private cwd?: string;

  constructor(o: { model?: string; cwd?: string } = {}) {
    this.model = o.model ?? "sonnet";
    this.cwd = o.cwd;
  }

  private baseArgs(prompt: string, system: string): string[] {
    return [
      "-p",
      prompt,
      "--model",
      this.model,
      "--system-prompt",
      system,
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const prompt = renderConversation(req.messages);
    const args = [
      ...this.baseArgs(prompt, req.system),
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    const child = spawn("claude", args, { cwd: this.cwd, stdio: ["ignore", "pipe", "pipe"] });
    req.signal?.addEventListener("abort", () => child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let error: string | null = null;
    let usage: Usage = { input_tokens: 0, output_tokens: 0 };
    const lines = createInterface({ input: child.stdout });
    const closed = new Promise<number>((resolve) =>
      child.on("close", (code) => resolve(code ?? 1)),
    );
    for await (const line of lines) {
      let e: {
        type?: string;
        is_error?: boolean;
        result?: string;
        usage?: { input_tokens?: number; output_tokens?: number };
        event?: { type?: string; delta?: { type?: string; text?: string } };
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
      } else if (e.type === "result") {
        if (e.is_error) error = e.result ?? "claude failed";
        usage = {
          input_tokens: e.usage?.input_tokens ?? 0,
          output_tokens: e.usage?.output_tokens ?? 0,
        };
      }
    }
    const code = await closed;
    if (error) throw new ProviderError(this.id, error);
    if (code !== 0 && !req.signal?.aborted) {
      throw new ProviderError(this.id, stderr.trim().slice(-500) || `claude exited ${code}`);
    }
    yield { type: "done", stop: "end", usage };
  }

  async json<T>(req: JsonRequest, schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }> {
    const args = [
      ...this.baseArgs(req.prompt, req.system),
      "--output-format",
      "json",
      "--json-schema",
      // claude --json-schema validates against draft-07; zod defaults to 2020-12.
      JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" })),
    ];
    const { stdout, stderr, code } = await run(args, this.cwd, req.signal);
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

/** The transcript as text, with tool activity summarized so it reads as one thread. */
export function renderConversation(messages: ProviderMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const text = messageText(m).trim();
    const tools = m.parts.filter((p) => p.type === "tool_call").map((p) => p.name);
    const results = m.parts.filter((p) => p.type === "tool_result");
    if (m.role === "user" && results.length && !text) continue;
    const who = m.role === "user" ? "User" : "fio";
    const extra = tools.length ? ` [called ${tools.join(", ")}]` : "";
    if (text || extra) lines.push(`${who}:${extra} ${text}`.trimEnd());
  }
  const last = messages.at(-1);
  if (last?.role !== "user") lines.push("User: (continue)");
  return `${lines.join("\n\n")}\n\nfio:`;
}

function run(args: string[], cwd: string | undefined, signal?: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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
}
