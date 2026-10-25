import type { z } from "zod";
import type { Attachment } from "../../shared/attachments.ts";
import type { Part, Role } from "../../shared/schema.ts";

/**
 * The transport boundary. Nothing provider-specific crosses it: the capo and subagents
 * speak in these types, and each provider translates: Anthropic, `claude -p`, and
 * OpenAI-compatible endpoints (OpenAI itself, local models).
 */

export type ProviderPart = Exclude<Part, Attachment> | (Attachment & { data: string });
export type ProviderMessage = { role: Role; parts: ProviderPart[] };

export type ToolSpec = {
  name: string;
  description: string;
  /** JSON Schema for the input, draft 2020-12 or draft 7; providers convert as needed. */
  input_schema: Record<string, unknown>;
};

export type Usage = { input_tokens: number; output_tokens: number };

export type StopReason = "end" | "tool_calls" | "max_tokens" | "refusal";

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  /** A tool the transport already ran (native tool use through a bridge): record, do not run. */
  | {
      type: "tool_done";
      id: string;
      name: string;
      input: Record<string, unknown>;
      content: string;
      is_error: boolean;
    }
  | { type: "done"; stop: StopReason; usage: Usage };

export type StreamRequest = {
  system: string;
  messages: ProviderMessage[];
  tools?: ToolSpec[];
  max_tokens?: number;
  signal?: AbortSignal;
  /** Where a transport with native tool use can call back to run a tool: the turn's URL and token. */
  bridge?: { url: string; token: string };
};

export type JsonRequest = {
  system: string;
  prompt: string;
  signal?: AbortSignal;
};

export type Capabilities = {
  /** Tool calls come back as events and results go back as parts. */
  tools: boolean;
  /** `json` validates against a schema the provider enforces. */
  json: boolean;
};

export interface Provider {
  readonly id: string;
  readonly model: string;
  readonly capabilities: Capabilities;
  /** Stream one assistant turn. Ends with exactly one `done` event. */
  stream(req: StreamRequest): AsyncIterable<StreamEvent>;
  /** One structured answer, validated against `schema`. */
  json<T>(req: JsonRequest, schema: z.ZodType<T>): Promise<{ data: T; usage: Usage }>;
}

export class ProviderError extends Error {
  provider: string;
  constructor(provider: string, message: string) {
    super(message);
    this.provider = provider;
  }
}
