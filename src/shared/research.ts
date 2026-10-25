import { z } from "zod";
import { Profile } from "./jobs.ts";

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

/**
 * How a research job works: `write-up` from what fio knows (a subagent), `read` a repo's
 * code and docs without editing, or `prototype` by trying things in the job's worktree.
 */
export const RESEARCH_MODES = ["write-up", "read", "prototype"] as const;
export const ResearchMode = z.enum(RESEARCH_MODES);
export type ResearchMode = z.infer<typeof ResearchMode>;

export const ResearchBudget = z.object({
  /** Wall time; the worker stops the job when it runs out. */
  minutes: z.number().int().positive().max(1440).optional(),
  /** Model tokens, given to the job as a limit to work within; not metered by the worker. */
  tokens: z.number().int().positive().optional(),
});
export type ResearchBudget = z.infer<typeof ResearchBudget>;

/** The file an agent writes its write-up to, at the root of the job's worktree. */
export const RESEARCH_FILE = "RESEARCH.md";

/** What a research job gets without asking. More than this is proposed and confirmed first. */
export const DEFAULT_RESEARCH_BUDGET = { minutes: 30, tokens: 500_000 } as const;

/** The budget a job runs with: the defaults, overridden field by field. */
export function researchBudget(b: ResearchBudget | undefined): Required<ResearchBudget> {
  return { ...DEFAULT_RESEARCH_BUDGET, ...b };
}

/** Whether a budget asks for more than the default, so it needs a confirmation. */
export function overBudget(b: ResearchBudget | undefined): boolean {
  const r = researchBudget(b);
  return r.minutes > DEFAULT_RESEARCH_BUDGET.minutes || r.tokens > DEFAULT_RESEARCH_BUDGET.tokens;
}

/**
 * A research job request: a new question, a follow-up on a document, or the document's
 * question run again (a name alone).
 */
export const StartResearch = z
  .object({
    name: ResearchName.optional().describe(
      "The document: required for a follow-up or a re-run; for a new question, chooses its name (derived from the question when absent).",
    ),
    question: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("A new question; creates the document."),
    follow_up: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .optional()
      .describe("A follow-up on an existing document; the result becomes its next revision."),
    mode: ResearchMode.default("write-up"),
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "owner/name")
      .optional()
      .describe("The repo to read or prototype in; read and prototype only."),
    project: z.string().optional().describe("owner/name or a topic; the repo by default."),
    harness: z
      .enum(["claude-code", "codex"])
      .optional()
      .describe("For read and prototype; chosen by round robin when absent."),
    budget: ResearchBudget.optional(),
    sprites: z.boolean().default(false).describe("May it create throwaway Sprites. Not yet."),
    profile: Profile.partial().optional().describe("Override the model tier, effort, or model."),
  })
  .superRefine((r, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (r.question && r.follow_up) issue("question and follow_up are exclusive");
    if (!r.question && !r.name) issue("a new question, or the name of a document");
    if (r.mode === "write-up" && r.repo) issue("a write-up reads no repo; use mode read");
    if (r.mode === "write-up" && r.harness) issue("a write-up runs on a subagent, not a harness");
    if (r.mode !== "write-up" && !r.repo) issue(`mode ${r.mode} needs a repo`);
  });
export type StartResearch = z.infer<typeof StartResearch>;
