import type { Hono } from "hono";
import { z } from "zod";
import type { AppOptions } from "../app.ts";
import { LANE_MODES } from "../lanes.ts";
import type { RepoProfiles } from "../repoprofile.ts";

/** Resident lanes and repo profiles. */
export function registerLaneRoutes(
  app: Hono,
  o: Pick<AppOptions, "lanes">,
  d: { profiles: RepoProfiles; profileOf: RepoProfiles["get"] },
) {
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

  // --- repo profiles (#133): read by lanes and the capo, written by lanes, the learner, a person ---
  const { profiles, profileOf } = d;
  app.get("/api/profiles", (c) => c.json({ profiles: profiles.list() }));

  app.get("/api/profiles/:owner/:name", (c) => {
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    const profile = profileOf(repo);
    return profile
      ? c.json({ ...profile, revisions: profiles.revisions(repo) })
      : c.json({ error: "no profile" }, 404);
  });

  // A write with source "hand" is a person's edit: its lines are kept when learned ones arrive.
  app.put("/api/profiles/:owner/:name", async (c) => {
    const body = z
      .object({
        text: z.string().trim().min(1).max(20_000),
        source: z.string().max(200).default("hand"),
        job_id: z.string().max(64).optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
    return c.json(
      profiles.write(repo, body.data.text, {
        source: body.data.source,
        job_id: body.data.job_id,
        hand: body.data.source === "hand",
      }),
    );
  });
}
