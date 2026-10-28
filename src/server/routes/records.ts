import type { Hono } from "hono";
import { z } from "zod";
import { currentSummary } from "../agents/summarize.ts";
import type { RECORD_KINDS } from "../records.ts";
import type { AppContext } from "./context.ts";

/** Tags and the records index. */
export function recordRoutes(app: Hono, ctx: Pick<AppContext, "o" | "tags">) {
  const { o, tags } = ctx;
  app.get("/api/tags", (c) => {
    const input = z
      .object({
        tags: z.string().max(2400).default(""),
        expand: z.coerce.number().int().min(0).max(3).default(0),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .safeParse(c.req.query());
    if (!input.success) return c.json({ error: input.error.message }, 400);
    try {
      const selected = input.data.tags.startsWith("[")
        ? z.array(z.string().trim().min(1).max(4096)).max(12).parse(JSON.parse(input.data.tags))
        : input.data.tags
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean);
      return c.json({
        tags: tags.list(),
        selected,
        neighbors: selected.length === 1 ? tags.neighbors(selected[0] as string) : [],
        items: tags.search(selected, input.data.expand, input.data.limit),
        ...tags.status(),
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  // --- records: notes, research, summaries, reports, messages; one index ---

  app.get("/api/records", (c) => {
    const q = c.req.query("q") ?? "";
    const kind = c.req.query("kind") as (typeof RECORD_KINDS)[number] | undefined;
    const limit = Math.min(Number(c.req.query("limit") ?? 20), 100);
    const hits = q
      ? o.records.search(q, { kind, limit })
      : o.records
          .list({ kind, limit })
          .map((r) => ({ ...r, snippet: r.text.slice(0, 160), rank: 0 }));
    return c.json({ records: hits, total: o.records.count(), summary: currentSummary(o.records) });
  });

  app.get("/api/records/:id", (c) => {
    const r = o.records.get(c.req.param("id"));
    return r ? c.json(r) : c.json({ error: "not found" }, 404);
  });
}
