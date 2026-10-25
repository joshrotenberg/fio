import type { Hono } from "hono";
import { z } from "zod";
import type { AppOptions } from "../app.ts";
import { LANE_MODES } from "../lanes.ts";

/** Resident lanes and repo profiles. */
export function registerLaneRoutes(app: Hono, o: Pick<AppOptions, "lanes">) {
  app.get("/api/lanes", (c) => c.json({ lanes: o.lanes?.list() ?? [] }));

  app.put("/api/lanes", async (c) => {
    if (!o.lanes) return c.json({ error: "lanes are not configured" }, 404);
    const body = z
      .object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), mode: z.enum(LANE_MODES) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    return c.json(o.lanes.set(body.data.repo, body.data.mode));
  });

  app.get("/api/lanes/report", (c) => {
    if (!o.lanes) return c.json({ error: "lanes are not configured" }, 404);
    const q = z
      .object({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        days: z.coerce.number().int().min(1).max(90).default(7),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json(o.lanes.report(q.data.repo, Date.now(), q.data.days));
  });

  app.get("/api/profiles/:owner/:name", (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const profile = o.lanes?.profile(repo);
    return profile
      ? c.json({ ...profile, revisions: o.lanes?.revisions(repo) ?? [] })
      : c.json({ error: "no profile" }, 404);
  });

  app.put("/api/profiles/:owner/:name", async (c) => {
    if (!o.lanes) return c.json({ error: "lanes are not configured" }, 404);
    const body = z
      .object({
        text: z.string().trim().min(1).max(20_000),
        source: z.string().max(200).default("hand"),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    return c.json(o.lanes.setProfile(repo, body.data.text, body.data.source));
  });
}
