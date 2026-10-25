import { z } from "zod";

/**
 * Jobs are data. The capo enqueues them, workers claim and run them, and every job ends in
 * a report in the same shape, whatever kind of work it was.
 */

export const PLACES = ["local", "sprite"] as const;
export type Place = (typeof PLACES)[number];

export const JOB_STATUSES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** What a job declares about itself, so placement can decide where it may run. */
export const JobNeeds = z.object({
  /** Repos it must have on disk, as owner/name. */
  repos: z.array(z.string()).optional(),
  /** Credentials present where it runs: "gh", "claude", "anthropic", "openai". */
  credentials: z.array(z.string()).optional(),
  /** Toolchains that must be installed where it runs: "rust", "elixir", "node", "zig", ... */
  tools: z.array(z.string()).optional(),
  /** It must not share a machine with other work. */
  isolation: z.boolean().optional(),
  /** Rough expected wall time in seconds. */
  duration: z.number().optional(),
});
export type JobNeeds = z.infer<typeof JobNeeds>;

export const TIERS = ["cheap", "mid", "strong"] as const;
export type Tier = (typeof TIERS)[number];
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];

/** How much model a job gets: a tier (mapped to a model per harness) and an effort. */
export const Profile = z.object({
  tier: z.enum(TIERS),
  effort: z.enum(EFFORTS),
  /** An explicit model name, overriding the tier's map for this job. */
  model: z.string().optional(),
});
export type Profile = z.infer<typeof Profile>;

export const ATTENTION_KINDS = ["question", "approval", "choice", "discuss"] as const;

/** Something a job needs from the person: answered in the panel, or in the chat for "discuss". */
export const AttentionItem = z.object({
  id: z.string(),
  kind: z.enum(ATTENTION_KINDS),
  text: z.string(),
  options: z.array(z.string()).default([]),
  /** The option the job recommends, shown as the primary button. */
  recommended: z.string().nullable().default(null),
  answer: z.string().nullable().default(null),
});
export type AttentionItem = z.infer<typeof AttentionItem>;

/** The report every job ends in: the five fields from the per-project status model. */
export const JobResult = z.object({
  done: z.string().default(""),
  next: z.string().default(""),
  blockers: z.string().default(""),
  decisions: z.string().default(""),
  snippet: z.string().default(""),
  attention: z.array(AttentionItem).default([]),
  artifacts: z
    .object({
      commits: z.array(z.string()).default([]),
      prs: z.array(z.string()).default([]),
      files: z.array(z.string()).default([]),
    })
    .default({ commits: [], prs: [], files: [] }),
  /**
   * A research job's write-up, as Markdown: the next revision of its document. Optional, so
   * other kinds and older workers are unaffected. See docs/research.md.
   */
  document: z.string().optional(),
});
export type JobResult = z.infer<typeof JobResult>;

/** What a worker reports to a job kind's model: the same fields, no ids. */
export const JobReport = JobResult.omit({ attention: true, artifacts: true }).extend({
  /** Empty when there is no write-up. Required in the emitted schema, as strict output needs. */
  document: z
    .string()
    .describe(
      "A research job's full write-up as Markdown; empty for every other job. Agent research jobs write RESEARCH.md and may leave this empty.",
    )
    .default(""),
  attention: z
    .array(
      z.object({
        kind: z.enum(ATTENTION_KINDS),
        text: z.string(),
        options: z.array(z.string()).default([]),
        /** One of the options when the job recommends it, else null. Required for strict schemas. */
        recommended: z.string().nullable().default(null),
      }),
    )
    .default([]),
});
export type JobReport = z.infer<typeof JobReport>;
/** What a kind may return: defaulted fields can be left out. */
export type JobReportInput = z.input<typeof JobReport>;

export const JobInput = z.object({
  project: z.string().describe("Repo as owner/name, or a topic for work not tied to a repo."),
  kind: z.string(),
  input: z.record(z.string(), z.unknown()).default({}),
  needs: JobNeeds.default({}),
  /** The agent harness for kinds that have one (claude-code, codex); the kind for the others. */
  harness: z.string().nullable().optional(),
});
export type JobInput = z.infer<typeof JobInput>;

export const Job = z.object({
  tags: z.array(z.string()).optional(),
  id: z.string(),
  project: z.string(),
  kind: z.string(),
  input: z.record(z.string(), z.unknown()),
  needs: JobNeeds,
  harness: z.string().nullable(),
  status: z.enum(JOB_STATUSES),
  place: z.enum(PLACES).nullable(),
  worker: z.string().nullable(),
  created_at: z.number().int(),
  claimed_at: z.number().int().nullable(),
  finished_at: z.number().int().nullable(),
  result: JobResult.nullable(),
  error: z.string().nullable(),
});
export type Job = z.infer<typeof Job>;

export const JOB_EVENT_TYPES = ["progress", "text", "usage", "status", "lane"] as const;
export const JobEventInput = z.object({
  type: z.enum(JOB_EVENT_TYPES),
  text: z.string().default(""),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type JobEventInput = z.infer<typeof JobEventInput>;

export const JobEvent = JobEventInput.extend({
  id: z.number().int(),
  job_id: z.string(),
  created_at: z.number().int(),
});
export type JobEvent = z.infer<typeof JobEvent>;

/** Optional observations keep older and third-party workers compatible. No credential values. */
export const WorkerDetails = z.object({
  name: z.string().optional(),
  platform: z.string().optional(),
  commit: z.string().optional(),
  started_at: z.number().int().optional(),
  versions: z
    .object({ "claude-code": z.string().optional(), codex: z.string().optional() })
    .optional(),
  checkouts: z
    .object({
      repos: z.array(z.string()),
      worktrees: z.array(z.object({ repo: z.string(), job_id: z.string() })),
      disk_mb: z.number().nonnegative().nullable(),
      observed_at: z.number().int(),
    })
    .optional(),
});
export type WorkerDetails = z.infer<typeof WorkerDetails>;

/** What a worker says about itself on every claim. */
export const WorkerClaim = z.object({
  details: WorkerDetails.optional(),
  control_version: z.literal(1).optional(),
  updating: z.boolean().optional(),
  place: z.enum(PLACES),
  kinds: z.array(z.string()),
  credentials: z.array(z.string()).default([]),
  repos: z.array(z.string()).default([]),
  /** Toolchains installed on the worker; a worker that can provision declares "mise" too. */
  tools: z.array(z.string()).optional(),
  max_jobs: z.number().int().min(1),
  running: z.number().int().min(0).default(0),
  cpus: z.number().int().default(0),
  free_mb: z.number().int().default(0),
  /** The fio commit the worker runs, when it runs from a checkout. */
  commit: z.string().optional(),
  /** How long the worker will wait for a job before asking again, in ms. */
  wait_ms: z.number().int().min(0).max(60_000).default(25_000),
});
export type WorkerClaim = z.infer<typeof WorkerClaim>;

export const WorkerInfo = WorkerClaim.omit({ wait_ms: true }).extend({
  id: z.string(),
  last_seen: z.number().int(),
});
export type WorkerInfo = z.infer<typeof WorkerInfo>;

export type WorkerView = WorkerInfo & {
  state: "idle" | "busy" | "updating" | "offline";
  uptime_ms: number | null;
  current_jobs: (Job & { elapsed_ms: number; last_progress: JobEvent | null })[];
  history: Job[];
  recent: { since: number; done: number; failed: number };
  last_failure: Job | null;
  restarts: Job[];
  restart_requested_at: number | null;
};
export type WorkersView = { workers: WorkerView[]; live: string[] };

export const FinishInput = z.union([
  z.object({ result: JobResult }),
  z.object({ error: z.string().min(1) }),
]);
export type FinishInput = z.infer<typeof FinishInput>;

/** Whether a worker's declaration satisfies a job's needs. Pure, used on both sides. */
export function canRun(
  w: Pick<WorkerClaim, "place" | "credentials" | "repos"> & { tools?: string[] },
  needs: JobNeeds,
): boolean {
  if (needs.isolation && w.place === "local") return false;
  if (needs.credentials?.some((c) => !w.credentials.includes(c))) return false;
  if (needs.repos?.some((r) => !w.repos.includes(r))) return false;
  // A worker with mise can install what it lacks; one without must already have it.
  const tools = w.tools ?? [];
  if (needs.tools?.some((t) => !tools.includes(t)) && !tools.includes("mise")) return false;
  return true;
}

/** A worker that updated itself: the commits it moved between, or why the update failed. */
export const WorkerRestart = z.object({
  project: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  error: z.string().optional(),
});
export type WorkerRestart = z.infer<typeof WorkerRestart>;
