import type { Hono } from "hono";
import type { AppOptions } from "../app.ts";
import type { Tagged } from "./shared.ts";

/** Watch: repo state in, jobs and proposals out. */
export function registerWatchRoutes(
  app: Hono,
  o: Pick<AppOptions, "watch" | "dashboard">,
  d: { tagged: Tagged },
) {
  const { tagged } = d;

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
  });

  app.get("/api/watch", (c) => c.json(watchView()));

  // ?dry=1 looks without queuing or proposing anything.
  app.post("/api/watch", async (c) => {
    const d = await o.dashboard.get(c.req.query("refresh") === "1");
    const touched = c.req.query("dry") === "1" ? [] : await o.watch.tick(d);
    if (c.req.query("dry") === "1") o.watch.preview(d);
    return c.json({ touched, ...watchView() });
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
