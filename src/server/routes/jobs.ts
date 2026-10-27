import type { Hono } from "hono";
import { z } from "zod";
import {
  FinishInput,
  JOB_STATUSES,
  type Job,
  JobEventInput,
  JobInput,
  WorkerClaim,
  WorkerRestart,
} from "../../shared/jobs.ts";
import type { AppOptions } from "../app.ts";
import { monthStart } from "../harness.ts";
import { profileFor } from "../profiles.ts";
import { profileBlock, type RepoProfiles } from "../repoprofile.ts";
import { SELF_REVIEW_SYSTEM, selfReviewPrompt } from "../selfreview.ts";
import type { SelfView, Tagged } from "./shared.ts";

/** Jobs: the queue the capo brokers and workers drain, the workers, and the self review. */
export function registerJobRoutes(
  app: Hono,
  o: Pick<AppOptions, "jobs" | "sprites" | "dashboard">,
  d: { tagged: Tagged; self: SelfView; staleMs: number; profileOf: RepoProfiles["get"] },
) {
  const { tagged, self, staleMs, profileOf } = d;
  /**
   * An agent job's prompt with its repo's profile ahead of the task, so the worker puts it after
   * the work-style rules. Added at claim, so a retry reads the profile as it is then.
   */
  const withProfile = (job: Job): Job => {
    const { repo, prompt } = job.input as { repo?: unknown; prompt?: unknown };
    if (!(job.kind === "claude-code" || job.kind === "codex")) return job;
    if (typeof repo !== "string" || typeof prompt !== "string") return job;
    const p = profileOf(repo);
    if (!p) return job;
    o.jobs.addEvents(job.id, [
      { type: "status", text: `repo profile revision ${p.revision} included`, data: {} },
    ]);
    return { ...job, input: { ...job.input, prompt: `${profileBlock(p)}\n\n${prompt}` } };
  };

  app.get("/api/jobs", (c) => {
    const q = z
      .object({
        status: z.enum(JOB_STATUSES).optional(),
        project: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json({
      jobs: o.jobs.list(q.data).map((j) => tagged("job", j)),
      open_attention: o.jobs.openAttention().map((j) => tagged("job", j)),
      workers: o.jobs.workers(),
      live: o.jobs.liveWorkers().map((w) => w.id),
      sprites: o.sprites?.list() ?? [],
      usage: o.jobs.harnessUsage(monthStart()),
      harnesses: o.jobs.availableHarnesses(),
    });
  });

  app.post("/api/jobs", async (c) => {
    const body = JobInput.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const job = o.jobs.enqueue(body.data);
    void o.sprites?.wakeIfNeeded(o.jobs);
    return c.json(job, 201);
  });

  app.get("/api/jobs/:id", (c) => {
    const job = o.jobs.get(c.req.param("id"));
    if (!job) return c.json({ error: "not found" }, 404);
    const after = Number(c.req.query("after") ?? 0);
    return c.json({ job, events: o.jobs.eventsOf(job.id, after) });
  });

  app.post("/api/jobs/:id/cancel", (c) => {
    const job = o.jobs.cancel(c.req.param("id"));
    return job ? c.json(job) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/jobs/:id/answer", async (c) => {
    const body = z
      .object({ item: z.string(), answer: z.string() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const job = o.jobs.answer(c.req.param("id"), body.data.item, body.data.answer);
    return job ? c.json(job) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/jobs/:id/events", async (c) => {
    const body = z
      .object({ events: z.array(JobEventInput).max(500) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    if (!o.jobs.get(id)) return c.json({ error: "not found" }, 404);
    return c.json({ added: o.jobs.addEvents(id, body.data.events) });
  });

  app.post("/api/jobs/:id/finish", async (c) => {
    const body = FinishInput.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    try {
      return c.json(o.jobs.finish(c.req.param("id"), body.data));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
  });

  // A self review: a subagent reads what fio is, what failed, and what is open, and suggests issues.
  app.post("/api/self-review", async (c) => {
    const d = await o.dashboard.get();
    const fio = d.repos.find((r) => `${r.owner}/${r.name}`.endsWith("/fio"));
    const job = o.jobs.enqueue({
      project: fio ? `${fio.owner}/${fio.name}` : "fio",
      kind: "subagent",
      input: {
        system: SELF_REVIEW_SYSTEM,
        prompt: selfReviewPrompt(self(), fio?.issues ?? []),
        profile: profileFor("self_review"),
      },
      needs: {},
    });
    return c.json(job, 201);
  });

  // --- workers ---

  app.get("/api/workers", (c) =>
    c.json({
      workers: o.jobs.workerViews(),
      live: o.jobs.liveWorkers().map((w) => w.id),
      sprites: o.sprites?.list() ?? [],
    }),
  );

  // A worker that updated itself records the restart as a finished job, for the Jobs panel.
  app.post("/api/workers/:id/restart", async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (
      z
        .object({ request: z.literal(true) })
        .strict()
        .safeParse(raw).success
    ) {
      try {
        o.jobs.requestRestart(c.req.param("id"));
        return c.json({ requested: true }, 202);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
      }
    }
    const body = WorkerRestart.safeParse(raw);
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    const { project, from, to, error } = body.data;
    const place = o.jobs.workers().find((w) => w.id === id)?.place ?? "local";
    const short = (s: string) => s.slice(0, 7);
    const job = o.jobs.record(
      { project, kind: "restart", input: { from, to }, needs: {} },
      { id, place },
      error
        ? { error: `update from ${short(from)} to ${short(to)} failed: ${error}` }
        : {
            result: {
              done:
                from === to
                  ? `Worker ${id} restarting at ${short(to)} by request.`
                  : `Worker ${id} updated from ${short(from)} to ${short(to)} and restarted.`,
              next: "",
              blockers: "",
              decisions: "",
              snippet: `${short(from)}..${short(to)}`,
              attention: [],
              artifacts: { commits: [to], prs: [], files: [] },
            },
          },
    );
    return c.json(job, 201);
  });

  // A worker asks for work and waits. The open request is also its heartbeat, and later
  // what keeps a Sprite capo awake.
  app.post("/api/workers/:id/claim", async (c) => {
    const body = WorkerClaim.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const id = c.req.param("id");
    o.jobs.requeueStale(staleMs);
    const first = o.jobs.claim(id, body.data);
    if (first) return c.json({ job: withProfile(first) });
    if (o.jobs.restartRequested(id) !== null) return c.json({ job: null, restart: true });
    const job = await new Promise<Job | undefined>((resolve) => {
      const timer = setTimeout(() => {
        o.jobs.events.off("job", retry);
        resolve(undefined);
      }, body.data.wait_ms);
      const retry = () => {
        const j = o.jobs.claim(id, body.data);
        if (j || o.jobs.restartRequested(id) !== null) {
          clearTimeout(timer);
          o.jobs.events.off("job", retry);
          resolve(j);
        }
      };
      o.jobs.events.on("job", retry);
    });
    return c.json({
      job: job ? withProfile(job) : null,
      restart: o.jobs.restartRequested(id) !== null,
    });
  });
}
