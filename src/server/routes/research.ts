import type { Hono } from "hono";
import { ResearchStatus, StartResearch } from "../../shared/research.ts";
import { activeResearchJob, needsConfirmation, startResearch } from "../agents/research.ts";
import type { AppContext } from "./context.ts";

/** Research documents and follow-ups from the document view. */
export function researchRoutes(app: Hono, ctx: Pick<AppContext, "o" | "research">) {
  const { o, research } = ctx;
  // --- research: one document per question, with revisions ---

  app.get("/api/research", (c) => {
    const status = ResearchStatus.safeParse(c.req.query("status"));
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    return c.json({
      research: research.list({
        status: status.success ? status.data : undefined,
        project: c.req.query("project") || undefined,
        q: c.req.query("q") || undefined,
        limit,
      }),
    });
  });

  app.get("/api/research/:name", (c) => {
    const name = c.req.param("name");
    const d = research.get(name);
    const job = d ? activeResearchJob(o.jobs, name) : undefined;
    return d
      ? c.json({
          ...d,
          revisions: research.revisions(name),
          job: job ? { id: job.id, status: job.status, mode: job.input.mode ?? null } : null,
        })
      : c.json({ error: "not found" }, 404);
  });

  // A follow-up from the document view, or its question run again when the text is empty.
  // It starts what start_research starts at once; anything that needs the person's
  // confirmation (a prototype, a bigger budget) is refused with the reason, for the chat.
  app.post("/api/research/:name/follow-up", async (c) => {
    const name = c.req.param("name");
    if (!research.get(name)) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = StartResearch.safeParse({
      name,
      follow_up:
        typeof body.follow_up === "string" && body.follow_up.trim() ? body.follow_up : undefined,
      mode: body.mode,
      repo: body.repo || undefined,
    });
    if (!parsed.success)
      return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
    const why = needsConfirmation(parsed.data);
    if (why) return c.json({ error: `${why}; ask for it in the chat` }, 409);
    try {
      const { job } = startResearch({ research, jobs: o.jobs }, parsed.data);
      return c.json({ job: job.id, kind: job.kind, status: job.status });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
  });
}
