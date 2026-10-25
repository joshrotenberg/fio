import type { Hono } from "hono";
import type { AppOptions } from "../app.ts";
import type { ConfirmAction, Tagged } from "./shared.ts";

/** Actions: writes the capo proposed, waiting for the person. */
export function registerActionRoutes(
  app: Hono,
  o: Pick<AppOptions, "actions">,
  d: { tagged: Tagged; confirmAction: ConfirmAction },
) {
  const { tagged, confirmAction } = d;

  app.get("/api/actions", (c) =>
    c.json({
      actions: o.actions.list().map((a) => tagged("action", a)),
      open: o.actions.open(Date.now() - 24 * 3600_000).map((a) => tagged("action", a)),
    }),
  );

  app.post("/api/actions/:id/confirm", async (c) => {
    const before = o.actions.get(c.req.param("id"));
    if (!before) return c.json({ error: "not found" }, 404);
    if (before.status !== "proposed") return c.json(before);
    const a = await confirmAction(before.id);
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });

  app.post("/api/actions/:id/dismiss", (c) => {
    const a = o.actions.dismiss(c.req.param("id"));
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });

  // A failed write proposed again, to confirm once more.
  app.post("/api/actions/:id/retry", (c) => {
    const a = o.actions.retry(c.req.param("id"));
    return a ? c.json(a) : c.json({ error: "not found" }, 404);
  });
}
