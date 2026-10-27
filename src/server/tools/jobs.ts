import { z } from "zod";
import { JOB_EVENT_TYPES, JobInput, Profile } from "../../shared/jobs.ts";
import { chooseHarness, HARNESSES, type Harness, monthStart } from "../harness.ts";
import type { JobStore } from "../jobs.ts";
import { PROFILES } from "../profiles.ts";

import { COMMENT_LIMIT, clip, type Tool, tool } from "./shared.ts";

/** The broker's own tools: put work on the queue and read what workers did with it. */
export function jobTools(jobs: JobStore): Tool[] {
  return [
    tool(
      "list_workers",
      "Workers: identity, live state, current jobs and progress, capabilities, checkout usage, recent results and restarts. Missing observations are unknown.",
      z.object({}),
      async () => ({ workers: jobs.workerViews(), live: jobs.liveWorkers().map((w) => w.id) }),
    ),
    tool(
      "enqueue_job",
      `Put a job on the queue for a worker. Kinds: shell (input: {repo?, command}), agent (input: {repo, prompt}; picks claude-code or codex by round robin), claude-code or codex (the same, on that harness), subagent (input: {prompt, system?}). Needs name what the job must have where it runs: repos, credentials (gh, claude, codex), tools, isolation. profile sets the model tier (cheap, mid, strong) and effort (low, medium, high); the default per action is ${JSON.stringify(PROFILES)}.`,
      JobInput.extend({ profile: Profile.partial().optional() }),
      async ({ profile, ...input }) => {
        let kind = input.kind;
        if (kind === "agent") {
          const live = jobs.availableHarnesses() as Harness[];
          kind =
            chooseHarness(live.length ? live : [...HARNESSES], jobs.harnessUsage(monthStart())) ??
            "claude-code";
        }
        const j = jobs.enqueue({
          ...input,
          kind,
          input: profile ? { ...input.input, profile } : input.input,
          harness: kind === "claude-code" || kind === "codex" ? kind : null,
        });
        return { id: j.id, status: j.status, kind: j.kind, project: j.project };
      },
    ),
    tool(
      "list_jobs",
      "Jobs on the queue and recent results: running first, then queued, then finished.",
      z.object({
        status: z.enum(["queued", "running", "done", "failed", "cancelled"]).optional(),
        project: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ status, project, limit }) =>
        jobs.list({ status, project, limit }).map((j) => ({
          id: j.id,
          kind: j.kind,
          project: j.project,
          status: j.status,
          worker: j.worker,
          created_at: new Date(j.created_at).toISOString(),
          done: j.result?.done ?? null,
          error: j.error,
        })),
    ),
    tool(
      "get_job",
      "One job with its report and the last events, by id or a unique id prefix.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const j = jobs.find(id);
        if (!j) throw new Error(`no job ${id}`);
        const events = jobs.eventsOf(j.id).slice(-30);
        return { ...j, events: events.map((e) => ({ type: e.type, text: e.text.slice(0, 500) })) };
      },
    ),
    tool(
      "job_events",
      "The event stream of a job (progress, text, usage, status), the last ones by default. after reads on from an event id.",
      z.object({
        id: z.string().describe("Job id or a unique prefix."),
        tail: z.number().int().min(1).max(200).default(50),
        after: z.number().int().min(0).default(0).describe("Only events after this event id."),
        type: z.enum(JOB_EVENT_TYPES).optional(),
      }),
      async ({ id, tail: n, after, type }) => {
        const j = jobs.find(id);
        if (!j) throw new Error(`no job ${id}`);
        const all = jobs.eventsOf(j.id, after, 5000).filter((e) => !type || e.type === type);
        return {
          id: j.id,
          kind: j.kind,
          project: j.project,
          status: j.status,
          total: all.length,
          events: all.slice(-n).map((e) => ({
            id: e.id,
            type: e.type,
            text: clip(e.text, COMMENT_LIMIT),
            ...(Object.keys(e.data).length ? { data: e.data } : {}),
            at: new Date(e.created_at).toISOString(),
          })),
        };
      },
    ),
    tool(
      "answer_attention",
      "Answer a question, approval, or choice from a job report, as the Jobs panel does. A choice or approval takes one of its options (yes or no for an approval without options). Only when the person has given the answer.",
      z.object({
        job: z.string().describe("Job id or a unique prefix."),
        item: z.string().describe("The attention item's id."),
        answer: z.string().trim().min(1),
      }),
      async ({ job, item, answer }) => {
        const j = jobs.find(job);
        if (!j) throw new Error(`no job ${job}`);
        const items = j.result?.attention ?? [];
        const a = items.find((x) => x.id === item);
        if (!a)
          throw new Error(
            `job ${j.id} has no attention item ${item}: ${items.map((x) => x.id).join(", ") || "none"}`,
          );
        if (a.answer !== null) throw new Error(`${a.id} is already answered: ${a.answer}`);
        const options = a.options.length ? a.options : a.kind === "approval" ? ["yes", "no"] : [];
        let value = answer;
        if (options.length && a.kind !== "question" && a.kind !== "discuss") {
          const match = options.find((o) => o.toLowerCase() === answer.toLowerCase());
          if (!match) throw new Error(`${a.id} takes one of: ${options.join(", ")}`);
          value = match;
        }
        jobs.answer(j.id, a.id, value);
        return {
          job: j.id,
          kind: j.kind,
          project: j.project,
          item: { id: a.id, kind: a.kind, text: a.text, answer: value },
        };
      },
    ),
    tool(
      "usage",
      "Jobs by harness and tokens by provider and model for a calendar month (UTC), for the round-robin budget picture. The current month by default.",
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "YYYY-MM")
          .optional(),
      }),
      async ({ month }) => {
        const since = month
          ? Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1)
          : monthStart();
        const d = new Date(since);
        const until = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
        return {
          month: d.toISOString().slice(0, 7),
          jobs_by_harness: jobs.harnessUsage(since, until),
          tokens: jobs.tokenUsage(since, until),
        };
      },
    ),
  ];
}
