import { z } from "zod";
import type { ToolSpec } from "../providers/types.ts";

/** A tool the capo can call: a provider-neutral spec plus the function behind it. */
export type Tool = {
  spec: ToolSpec;
  run: (input: unknown) => Promise<string>;
};

const RESULT_LIMIT = 24_000;

/** Bound a tool result before it reaches the model or the stored conversation. */
export function limitResult(content: string): string {
  return content.length > RESULT_LIMIT ? `${content.slice(0, RESULT_LIMIT)}\n(truncated)` : content;
}

export function tool<I>(
  name: string,
  description: string,
  schema: z.ZodType<I>,
  run: (input: I) => Promise<unknown>,
): Tool {
  return {
    spec: { name, description, input_schema: z.toJSONSchema(schema) },
    run: async (raw) => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error(`invalid input: ${parsed.error.message}`);
      const out = await run(parsed.data);
      return typeof out === "string" ? out : JSON.stringify(out, null, 1);
    },
  };
}

export const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name");

export const COMMENT_LIMIT = 2000;

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n(clipped)` : s);
