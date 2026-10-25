import { z } from "zod";

/** Research: one document per question, with a stable name and a revision history. */

export const RESEARCH_STATUSES = ["open", "answered", "superseded"] as const;
export const ResearchStatus = z.enum(RESEARCH_STATUSES);
export type ResearchStatus = z.infer<typeof ResearchStatus>;

/** The name is the key and the mirror's file name, so it stays a plain slug. */
export const ResearchName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "lowercase letters, digits, and dashes");

export const ResearchRevision = z.object({
  research_name: z.string(),
  n: z.number().int().positive(),
  /** The question or the follow-up that produced this revision. */
  prompt: z.string(),
  text: z.string(),
  /** Empty when the capo wrote it in the chat. */
  job_id: z.string(),
  created_at: z.number().int(),
});
export type ResearchRevision = z.infer<typeof ResearchRevision>;

export const ResearchDocument = z.object({
  name: z.string(),
  question: z.string(),
  project: z.string(),
  status: ResearchStatus,
  superseded_by: z.string(),
  /** Issues and PRs as `owner/name#N`. */
  links: z.array(z.string()),
  /** The `research` record holding the current revision; empty before the first one. */
  record_id: z.string(),
  revisions: z.number().int().nonnegative(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type ResearchDocument = z.infer<typeof ResearchDocument>;

/** Turn a title or question into a document name. */
export function researchSlug(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "research"
  );
}
