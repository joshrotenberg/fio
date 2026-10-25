import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import type {
  JsonRequest,
  Provider,
  ProviderMessage,
  ProviderPart,
  StopReason,
  StreamEvent,
  StreamRequest,
  Usage,
} from "./types.ts";
import { ProviderError } from "./types.ts";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

/** The Anthropic API through the official SDK. Thinking stays on; effort is the dial. */
export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  readonly model: string;
  readonly capabilities = { tools: true, json: true };
  private client: Anthropic;
  private effort: "low" | "medium" | "high";

  constructor(o: { apiKey: string; model?: string; effort?: "low" | "medium" | "high" }) {
    this.client = new Anthropic({ apiKey: o.apiKey });
    this.model = o.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.effort = o.effort ?? "medium";
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: req.max_tokens ?? 16000,
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        output_config: { effort: this.effort },
        tools: req.tools?.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.input_schema as Anthropic.Tool.InputSchema,
        })),
        messages: req.messages.map(toParam),
      },
      { signal: req.signal },
    );
    // Text deltas go out as they arrive; tool calls are read from the final message so the
    // input is complete and parsed.
    let message: Anthropic.Message;
    try {
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        }
      }
      message = await stream.finalMessage();
    } catch (e) {
      throw this.wrap(e);
    }
    for (const block of message.content) {
      if (block.type === "tool_use") {
        yield {
          type: "tool_call",
          id: block.id,
          name: block.name,
          input: (block.input ?? {}) as Record<string, unknown>,
        };
      }
    }
    yield { type: "done", stop: stopReason(message), usage: usageOf(message.usage) };
  }

  async json<T>(req: JsonRequest, schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }> {
    try {
      const res = await this.client.messages.parse(
        {
          model: this.model,
          max_tokens: 16000,
          system: req.system,
          output_config: { effort: this.effort, format: zodOutputFormat(schema) },
          messages: [{ role: "user", content: req.prompt }],
        },
        { signal: req.signal },
      );
      if (res.parsed_output == null) {
        throw new ProviderError(this.id, `no structured output (stop: ${res.stop_reason})`);
      }
      return { data: res.parsed_output as T, usage: usageOf(res.usage) };
    } catch (e) {
      throw this.wrap(e);
    }
  }

  private wrap(e: unknown): Error {
    if (e instanceof ProviderError) return e;
    if (e instanceof Anthropic.AuthenticationError) {
      return new ProviderError(this.id, "Anthropic rejected the API key.");
    }
    if (e instanceof Anthropic.RateLimitError) {
      return new ProviderError(this.id, "Anthropic rate limit reached; try again shortly.");
    }
    if (e instanceof Anthropic.APIError) {
      return new ProviderError(this.id, `Anthropic API error ${e.status}: ${e.message}`);
    }
    return new ProviderError(this.id, e instanceof Error ? e.message : String(e));
  }
}

function stopReason(m: Anthropic.Message): StopReason {
  switch (m.stop_reason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end";
  }
}

function usageOf(u: Anthropic.Usage): Usage {
  return {
    input_tokens:
      u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    output_tokens: u.output_tokens,
  };
}

function toParam(m: ProviderMessage): Anthropic.MessageParam {
  const content = m.parts.filter((p) => p.type !== "text" || p.text.length > 0).map(toBlock);
  return { role: m.role, content };
}

function toBlock(p: ProviderPart): Anthropic.ContentBlockParam {
  switch (p.type) {
    case "text":
      return { type: "text", text: p.text };
    case "image":
      return { type: "image", source: { type: "base64", media_type: p.media_type, data: p.data } };
    case "document":
      return {
        type: "document",
        title: p.name,
        source: { type: "text", media_type: "text/plain", data: p.data },
      };
    case "tool_call":
      return { type: "tool_use", id: p.id, name: p.name, input: p.input };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: p.call_id,
        content: p.content,
        is_error: p.is_error,
      };
  }
}
