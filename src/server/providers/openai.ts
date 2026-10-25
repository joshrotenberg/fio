import { z } from "zod";
import type {
  JsonRequest,
  Provider,
  ProviderMessage,
  StopReason,
  StreamEvent,
  StreamRequest,
  ToolSpec,
  Usage,
} from "./types.ts";
import { ProviderError } from "./types.ts";

export const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-5";

/** Chat completions messages, as much of the shape as fio sends. */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContent[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type ChatContent =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ChatToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type ChatUsage = { prompt_tokens?: number; completion_tokens?: number };

type ChunkToolCall = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type Chunk = {
  choices?: {
    delta?: { content?: string | null; refusal?: string | null; tool_calls?: ChunkToolCall[] };
    finish_reason?: string | null;
  }[];
  usage?: ChatUsage | null;
  /** Servers report failures that start after the 200 as an error payload in the stream. */
  error?: { message?: string } | string | null;
};

type Completion = {
  choices?: {
    message?: { content?: string | null; refusal?: string | null };
    finish_reason?: string | null;
  }[];
  usage?: ChatUsage | null;
};

export type OpenAICompatibleOptions = {
  /** Registry id: "openai" for OpenAI itself, "local" for a model server on the network. */
  id?: string;
  baseUrl?: string;
  /** Sent as a Bearer token when present; local servers usually need none. */
  apiKey?: string;
  model: string;
  /** OpenAI wants max_completion_tokens; most local servers only know max_tokens. */
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
};

/**
 * Any endpoint that speaks OpenAI chat completions: OpenAI, Ollama, LM Studio, vLLM. Plain
 * `fetch`, so there is no SDK to keep in step with each server's quirks.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  readonly model: string;
  readonly capabilities = { tools: true, json: true };
  private baseUrl: string;
  private apiKey: string;
  private maxTokensParam: "max_tokens" | "max_completion_tokens";

  constructor(o: OpenAICompatibleOptions) {
    this.id = o.id ?? "openai";
    this.model = o.model;
    this.baseUrl = (o.baseUrl ?? DEFAULT_OPENAI_URL).replace(/\/+$/, "");
    this.apiKey = o.apiKey ?? "";
    this.maxTokensParam = o.maxTokensParam ?? "max_tokens";
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: toMessages(req.system, req.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) body.tools = toTools(req.tools);
    if (req.max_tokens) body[this.maxTokensParam] = req.max_tokens;
    const res = await this.post(body, req.signal);
    if (!res.body) throw new ProviderError(this.id, "empty response body");

    // Text goes out as it arrives; tool calls come in pieces keyed by index and go out
    // once the stream ends, with their arguments complete and parsed.
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finish: string | null = null;
    let refused = false;
    let complete = false;
    let usage: Usage = { input_tokens: 0, output_tokens: 0 };
    try {
      for await (const chunk of sse(res.body)) {
        if (chunk === DONE) {
          complete = true;
          continue;
        }
        if (chunk.error) {
          const msg = typeof chunk.error === "string" ? chunk.error : chunk.error.message;
          throw new ProviderError(this.id, `${this.id} stream error: ${msg ?? "unknown error"}`);
        }
        if (chunk.usage) usage = usageOf(chunk.usage);
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) {
          finish = choice.finish_reason;
          complete = true;
        }
        const delta = choice.delta;
        if (delta?.content) yield { type: "text", text: delta.content };
        if (delta?.refusal) {
          refused = true;
          yield { type: "text", text: delta.refusal };
        }
        for (const tc of delta?.tool_calls ?? []) {
          const index = tc.index ?? calls.size;
          const call = calls.get(index) ?? { id: "", name: "", args: "" };
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name += tc.function.name;
          if (tc.function?.arguments) call.args += tc.function.arguments;
          calls.set(index, call);
        }
      }
    } catch (e) {
      throw this.wrap(e);
    }
    // Nothing is released from the buffered tool calls unless the turn finished.
    if (!complete)
      throw new ProviderError(this.id, `${this.id} stream ended before the turn finished`);
    const ordered = [...calls.entries()].sort(([a], [b]) => a - b);
    for (const [index, call] of ordered) {
      yield {
        type: "tool_call",
        id: call.id || `call_${index}`,
        name: call.name,
        input: parseArguments(call.args),
      };
    }
    yield { type: "done", stop: stopReason(finish, calls.size > 0, refused), usage };
  }

  async json<T>(req: JsonRequest, schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }> {
    const jsonSchema = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<
      string,
      unknown
    >;
    delete jsonSchema.$schema;
    const res = await this.post(
      {
        model: this.model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.prompt },
        ],
        // Not strict: OpenAI's strict mode rejects optional fields, so the zod check below
        // is what holds the result to the schema.
        response_format: {
          type: "json_schema",
          json_schema: { name: "output", schema: jsonSchema, strict: false },
        },
      },
      req.signal,
    );
    let completion: Completion;
    try {
      completion = (await res.json()) as Completion;
    } catch (e) {
      throw this.wrap(e);
    }
    const choice = completion.choices?.[0];
    if (choice?.message?.refusal) {
      throw new ProviderError(this.id, `the model declined: ${choice.message.refusal}`);
    }
    const content = choice?.message?.content;
    if (!content) {
      throw new ProviderError(
        this.id,
        `no structured output (finish: ${choice?.finish_reason ?? "none"})`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      throw new ProviderError(this.id, "structured output is not valid JSON");
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new ProviderError(
        this.id,
        `structured output does not match the schema: ${parsed.error.message}`,
      );
    }
    return { data: parsed.data, usage: usageOf(completion.usage ?? {}) };
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ProviderError(
        this.id,
        `could not reach ${this.baseUrl}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (res.ok) return res;
    const detail = await errorDetail(res);
    if (res.status === 401) throw new ProviderError(this.id, `${this.id} rejected the API key.`);
    if (res.status === 429) {
      throw new ProviderError(this.id, `${this.id} rate limit reached; try again shortly.`);
    }
    throw new ProviderError(this.id, `${this.id} API error ${res.status}: ${detail}`);
  }

  private wrap(e: unknown): Error {
    if (e instanceof ProviderError) return e;
    if (e instanceof Error && e.name === "AbortError") return e;
    return new ProviderError(this.id, e instanceof Error ? e.message : String(e));
  }
}

/** fio's conversation as chat completions messages. Tool results become `role: tool`. */
export function toMessages(system: string, messages: ProviderMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "assistant") {
      const text = m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      const tool_calls: ChatToolCall[] = m.parts.flatMap((p) =>
        p.type === "tool_call"
          ? [
              {
                id: p.id,
                type: "function" as const,
                function: { name: p.name, arguments: JSON.stringify(p.input) },
              },
            ]
          : [],
      );
      out.push({
        role: "assistant",
        content: text || null,
        ...(tool_calls.length ? { tool_calls } : {}),
      });
      continue;
    }
    // Tool results answer the assistant message just before, so they come first.
    const text: string[] = [];
    const content: ChatContent[] = [];
    let attachments = false;
    for (const p of m.parts) {
      if (p.type === "tool_result") {
        out.push({
          role: "tool",
          tool_call_id: p.call_id,
          content: p.is_error ? `Error: ${p.content}` : p.content,
        });
      } else if (p.type === "text") {
        text.push(p.text);
        if (p.text) content.push({ type: "text", text: p.text });
      } else if (p.type === "image") {
        attachments = true;
        content.push({
          type: "image_url",
          image_url: { url: `data:${p.media_type};base64,${p.data}` },
        });
      } else if (p.type === "document") {
        attachments = true;
        content.push({ type: "text", text: `[Document: ${p.name}]\n${p.data}` });
      }
    }
    if (attachments) out.push({ role: "user", content });
    else if (text.length) out.push({ role: "user", content: text.join("\n\n") });
  }
  return out;
}

export function toTools(tools: ToolSpec[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

const DONE = Symbol("done");

/** Server-sent events from a chat completions stream, one parsed chunk per `data:` line. */
export async function* sse(body: ReadableStream<Uint8Array>): AsyncIterable<Chunk | typeof DONE> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const bytes of body) {
    buf += decoder.decode(bytes, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        yield DONE;
        return;
      }
      yield JSON.parse(data) as Chunk;
    }
  }
  const rest = buf.trim();
  if (rest.startsWith("data:")) {
    const data = rest.slice(5).trim();
    yield data === "[DONE]" ? DONE : (JSON.parse(data) as Chunk);
  }
}

function parseArguments(args: string): Record<string, unknown> {
  if (!args.trim()) return {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stopReason(finish: string | null, hasCalls: boolean, refused: boolean): StopReason {
  if (refused) return "refusal";
  if (finish === "length") return "max_tokens";
  if (finish === "content_filter") return "refusal";
  // Some local servers report "stop" even when the turn ends in tool calls.
  if (hasCalls || finish === "tool_calls" || finish === "function_call") return "tool_calls";
  return "end";
}

function usageOf(u: ChatUsage): Usage {
  return { input_tokens: u.prompt_tokens ?? 0, output_tokens: u.completion_tokens ?? 0 };
}

async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof j.error === "string") return j.error;
    if (j.error?.message) return j.error.message;
  } catch {}
  return text.slice(0, 300) || res.statusText;
}
