import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "./context.ts";

/** The watch loop and its work items. */
export function watchRoutes(app: Hono, ctx: Pick<AppContext, "o" | "tagged" | "settings">) {
  const { o, tagged, settings } = ctx;
  // --- watch: repo state in, jobs and proposals out ---

  const watchView = () => ({
    last: o.watch.last
      ? {
          at: o.watch.last.at,
          error: o.watch.last.error,
          candidates: o.watch.last.candidates.map((c) => ({
            repo: `${c.repo.owner}/${c.repo.name}`,
            action: c.action,
            number: c.number,
            title: c.title,
            ...c.decision,
          })),
        }
      : null,
    work: o.watch.list().map((w) => tagged("work", w)),
    sweep: o.watch.lastSweep,
    settings_changes: settings.changes(10),
  });

  // The dashboard polls this; a read also sweeps stale Needs you items, at most once a minute.
  app.get("/api/watch", (c) => {
    o.watch.sweepSoon();
    return c.json(watchView());
  });

  // ?dry=1 looks without queuing or proposing anything.
  app.post("/api/watch", async (c) => {
    const d = await o.dashboard.get(c.req.query("refresh") === "1");
    const touched = c.req.query("dry") === "1" ? [] : await o.watch.tick(d, Date.now(), "request");
    if (c.req.query("dry") === "1") o.watch.preview(d);
    return c.json({ touched, ...watchView() });
  });

  app.post("/api/work/dependencies/approve", async (c) => {
    const body = z
      .object({ ids: z.array(z.string().min(1)).min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "expected dependency proposal ids" }, 400);
    try {
      return c.json({ work: await o.watch.approveDependencies(body.data.ids) });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  app.post("/api/work/:id/approve", async (c) => {
    const w = await o.watch.approve(c.req.param("id"));
    return w ? c.json(w) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/work/:id/dismiss", (c) => {
    const w = o.watch.dismiss(c.req.param("id"));
    return w ? c.json(w) : c.json({ error: "not found" }, 404);
  });
}
