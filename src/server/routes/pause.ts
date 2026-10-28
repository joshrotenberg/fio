import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "./context.ts";

/** The global pause. */
export function pauseRoutes(app: Hono, ctx: Pick<AppContext, "o">) {
  const { o } = ctx;
  // --- the global pause (#150) ---

  app.get("/api/pause", (c) =>
    c.json({ ...(o.pause?.state() ?? { paused: false }), history: o.pause?.history() ?? [] }),
  );

  app.post("/api/pause", async (c) => {
    if (!o.pause) return c.json({ error: "pause is not configured" }, 404);
    const body = z
      .object({
        hours: z.number().positive().max(168).optional(),
        until: z.number().int().positive().optional(),
        reason: z.string().max(200).default(""),
        by: z.string().max(50).default("api"),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const until =
      body.data.until ?? (body.data.hours ? Date.now() + body.data.hours * 3_600_000 : null);
    try {
      return c.json(o.pause.pause({ until, reason: body.data.reason, by: body.data.by }));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  app.post("/api/resume", async (c) => {
    if (!o.pause) return c.json({ error: "pause is not configured" }, 404);
    const body = z
      .object({ by: z.string().max(50).default("api") })
      .safeParse(await c.req.json().catch(() => ({})));
    return c.json(o.pause.resume(body.success ? body.data.by : "api"));
  });
}
