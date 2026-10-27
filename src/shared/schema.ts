import { z } from "zod";
import { Attachment, MAX_ATTACHMENTS } from "./attachments.ts";
import { Release } from "./releases.ts";

/** One piece of a message: text, an attachment reference, or tool activity. */
export const Part = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), turn_error: z.string().optional() }),
  Attachment,
  z.object({
    type: z.literal("tool_call"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("tool_result"),
    call_id: z.string(),
    name: z.string(),
    content: z.string(),
    is_error: z.boolean().default(false),
  }),
]);
export type Part = z.infer<typeof Part>;

export const ROLES = ["user", "assistant"] as const;
export type Role = (typeof ROLES)[number];

/** A dashboard snapshot quoted above the message that starts a discussion. */
export const ItemContext = z.object({
  title: z.string().trim().min(1).max(300),
  text: z.string().trim().min(1).max(12000),
});
export type ItemContext = z.infer<typeof ItemContext>;

/** Reactions a bubble can carry. A reaction on a capo reply is feedback the capo reads. */
export const REACTIONS = ["+1"] as const;
export const Reaction = z.enum(REACTIONS);
export type Reaction = z.infer<typeof Reaction>;

export const Message = z.object({
  tags: z.array(z.string()).optional(),
  id: z.number().int(),
  role: z.enum(ROLES),
  parts: z.array(Part),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  /** The earlier message this one replies to, shown quoted above it. */
  reply_to: z.number().int().nullable().default(null),
  context: ItemContext.optional(),
  reaction: Reaction.nullable().default(null),
  created_at: z.number().int(),
});
export type Message = z.infer<typeof Message>;

export const ChatRequest = z
  .object({
    text: z.string().trim().max(20000),
    attachments: z.array(z.uuid()).max(MAX_ATTACHMENTS).optional(),
    reply_to: z.number().int().positive().optional(),
    context: ItemContext.optional(),
  })
  .refine((r) => r.text.length > 0 || (r.attachments?.length ?? 0) > 0, {
    message: "Add a message or an attachment.",
  });
export type ChatRequest = z.infer<typeof ChatRequest>;

/** Set a message's reaction, or clear it with null. */
export const ReactionRequest = z.object({ reaction: Reaction.nullable() });
export type ReactionRequest = z.infer<typeof ReactionRequest>;

/** Events on the chat stream, in the order the client sees them. */
export type ChatEvent =
  | { type: "user"; message: Message }
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; call_id: string; name: string; is_error: boolean; summary: string }
  | { type: "assistant"; message: Message }
  | {
      type: "proposal";
      id: string;
      kind: string;
      summary: string;
      input: Record<string, unknown>;
      tags?: string[];
    }
  | { type: "error"; error: string };

export const CHECK_STATES = ["success", "failure", "pending", "none"] as const;
export type CheckState = (typeof CHECK_STATES)[number];

export const MERGEABLE = ["mergeable", "conflicting", "unknown"] as const;
export const REVIEW = ["approved", "changes_requested", "review_required", "none"] as const;

export const PullSummary = z.object({
  tags: z.array(z.string()).optional(),

  auto_merge: z.boolean().optional(),
  kind: z.enum(["pull", "release"]).optional(),
  release: Release.optional(),
  base_sha: z.string().optional(),
  base_branch: z.string().optional(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  draft: z.boolean(),
  author: z.string(),
  author_type: z.string().optional(),
  author_association: z.string().optional(),
  created_at: z.string().optional(),
  branch: z.string(),
  checks: z.enum(CHECK_STATES),
  mergeable: z.enum(MERGEABLE),
  review: z.enum(REVIEW),
  changed_files: z.number().int().optional(),
  linked_issues: z.array(z.number().int()).optional(),
  additions: z.number().int(),
  deletions: z.number().int(),
  labels: z.array(z.string()),
  /** Paths the PR changes, the first hundred. */
  files: z.array(z.string()).default([]),
  body: z.string(),
  /** Commits on the branch and the head commit, so a review can be tied to what it saw. */
  commits: z.number().int(),
  head_sha: z.string(),
  updated_at: z.string(),
});

export const IssueSummary = z.object({
  tags: z.array(z.string()).optional(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  author_type: z.string().optional(),
  author_association: z.string().optional(),
  created_at: z.string().optional(),
  labels: z.array(z.string()),
  /** Open PRs that say they close this issue. */
  linked_prs: z.array(z.number().int()),
  updated_at: z.string(),
});
export type IssueSummary = z.infer<typeof IssueSummary>;
export type PullSummary = z.infer<typeof PullSummary>;

export const RepoStatus = z.object({
  owner: z.string(),
  name: z.string(),
  url: z.string(),
  private: z.boolean(),
  merge_methods: z.array(z.enum(["squash", "merge", "rebase"])).optional(),
  default_branch: z.string(),
  pushed_at: z.string(),
  open_issues: z.number().int(),
  pulls: z.array(PullSummary),
  issues: z.array(IssueSummary),
});
export type RepoStatus = z.infer<typeof RepoStatus>;

export const Dashboard = z.object({
  repos: z.array(RepoStatus),
  fetched_at: z.number().int(),
  error: z.string().nullable(),
});
export type Dashboard = z.infer<typeof Dashboard>;

/** The commit the capo runs, where that came from, and how far the default branch has moved. */
export const Build = z.object({
  /** fio's own repo, as owner/name, for links. */
  repo: z.string(),
  /** The full commit, or null when neither build.json nor a git checkout says. */
  commit: z.string().nullable(),
  /** build.json written by scripts/deploy.sh, the checkout's HEAD, or neither. */
  source: z.enum(["deploy", "checkout", "unknown"]),
  deployed_at: z.number().int().nullable(),
  /** The pull request whose merge queued the deploy, when it came from one. */
  pr: z.number().int().nullable(),
  /** When this server process started. */
  started_at: z.number().int(),
  branch: z.string(),
  /** Commits on the default branch that the running commit lacks; null when unknown. */
  behind: z.number().int().nullable(),
});
export type Build = z.infer<typeof Build>;

export const ProviderInfo = z.object({
  id: z.string(),
  model: z.string(),
  configured: z.boolean(),
  /** Observed calls only; configuration does not imply reachability. */
  last_call_at: z.number().int().nullable().optional(),
  last_latency_ms: z.number().int().nullable().optional(),
  last_error: z.string().nullable().optional(),
});
export type ProviderInfo = z.infer<typeof ProviderInfo>;

export const GitHubIdentity = z.object({
  login: z.string().nullable(),
  /** null when GitHub does not report OAuth scopes, including fine-grained tokens. */
  scopes: z.array(z.string()).nullable(),
});
export type GitHubIdentity = z.infer<typeof GitHubIdentity>;

/** What the panels and the header show. */
/** The global pause: while on, fio starts no automatic work (#150). */
export const PauseInfo = z.object({
  paused: z.boolean(),
  since: z.number().int().nullable(),
  until: z.number().int().nullable(),
  reason: z.string(),
  by: z.string(),
});
export type PauseInfo = z.infer<typeof PauseInfo>;

export const Status = z.object({
  capo: z.object({ provider: z.string(), model: z.string(), tools: z.boolean() }),
  providers: z.array(ProviderInfo),
  repos: z.array(z.string()),
  messages: z.number().int(),
  context_tokens: z.number().int(),
  /** Estimated tokens of conversation the capo sees each turn (FIO_CONTEXT_BUDGET). */
  context_budget: z.number().int().default(60_000),
  /** Messages covered by the running summary (0 when none yet). */
  summarized: z.number().int().default(0),
  /** The chat turn in progress, if any; a client can attach to it with GET /api/chat/stream. */
  turn: z.object({ id: z.string(), started_at: z.number().int() }).nullable().default(null),
  records: z.number().int().default(0),
  github: GitHubIdentity.extend({
    configured: z.boolean(),
    scopes: z.array(z.string()).nullable().optional(),
    error: z.string().nullable().optional(),
  }),
  build: Build.nullable().default(null),
  pause: PauseInfo.nullable().default(null),
});
export type Status = z.infer<typeof Status>;

/** Rough token estimate for context display, without a tokenizer. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Readable content, including the item snapshot for search, summaries, and reply quotes. */
export function messageText(m: Pick<Message, "parts" | "context">): string {
  const text = m.parts
    .flatMap((p) =>
      p.type === "text"
        ? [p.text]
        : p.type === "image" || p.type === "document"
          ? [`\n[Attachment: ${p.name}]`]
          : [],
    )
    .join("");
  return m.context ? `${m.context.title}\n${m.context.text}\n\n${text}` : text;
}
