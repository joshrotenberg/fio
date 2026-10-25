import { z } from "zod";
import { Release } from "./releases.ts";
import { CHECK_STATES } from "./schema.ts";

export const CHANGE_STATES = ["unknown", "draft", "open", "merged", "closed", "committed"] as const;

export const Change = z.object({
  repo: z.string(),
  kind: z.enum(["pull", "commit"]),
  release: Release.optional(),
  /** A PR number or a commit SHA, as referenced. */
  ref: z.string(),
  number: z.number().int().nullable(),
  title: z.string(),
  url: z.string(),
  state: z.enum(CHANGE_STATES),
  checks: z.enum(CHECK_STATES),
  updated_at: z.string().nullable(),
  /** fio worker output, or a reference in the conversation. */
  created_by: z.enum(["fio", "human"]),
});
export type Change = z.infer<typeof Change>;

export const Changes = z.object({
  changes: z.array(Change),
  fetched_at: z.number().int(),
  error: z.string().nullable(),
});
export type Changes = z.infer<typeof Changes>;
