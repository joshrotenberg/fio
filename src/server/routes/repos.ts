import type { Hono } from "hono";
import { z } from "zod";
import type { AppOptions } from "../app.ts";
import type { ChangeStore, ChangesCache } from "../changes.ts";
import type { Publications } from "../publications.ts";
import type { TagStore } from "../tags.ts";

/** The repos dashboard and the Changes panel. */
export function registerRepoRoutes(
  app: Hono,
  o: Pick<AppOptions, "dashboard" | "github">,
  d: {
    tags: TagStore;
    changes: ChangeStore;
    changesCache: ChangesCache;
    publications: Publications;
    /** Records PRs and commits referenced in messages since the last call. */
    captureMessages: () => void;
  },
) {
  const { tags, changes, changesCache, publications, captureMessages } = d;

  app.get("/api/repos", async (c) => {
    const dashboard = await o.dashboard.get(c.req.query("refresh") === "1");
    tags.flush();
    return c.json({
      ...dashboard,
      repos: dashboard.repos.map((r) => ({
        ...r,
        issues: r.issues.map((i) => ({
          ...i,
          tags: tags.itemTags(`issue:${r.owner}/${r.name}#${i.number}`),
        })),
        pulls: r.pulls.map((p) => ({
          ...p,
          tags: tags.itemTags(`pr:${r.owner}/${r.name}#${p.number}`),
        })),
      })),
    });
  });

  // One issue or PR by reference, for the title a link shows on hover. GitHub's issues
  // endpoint answers for PRs too. Answers are kept ten minutes.
  const refCache = new Map<string, { at: number; ref: unknown }>();
  app.get("/api/ref", async (c) => {
    const q = z
      .object({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
        number: z.coerce.number().int().positive(),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    const key = `${q.data.repo}#${q.data.number}`;
    const hit = refCache.get(key);
    if (hit && Date.now() - hit.at < 600_000) return c.json(hit.ref);
    try {
      const i = await o.github.rest<{
        title: string;
        state: string;
        html_url: string;
        pull_request?: { merged_at: string | null };
      }>(`/repos/${q.data.repo}/issues/${q.data.number}`);
      const ref = {
        repo: q.data.repo,
        number: q.data.number,
        title: i.title,
        kind: i.pull_request ? "pr" : "issue",
        state: i.pull_request?.merged_at ? "merged" : i.state,
        url: i.html_url,
      };
      refCache.set(key, { at: Date.now(), ref });
      return c.json(ref);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 404);
    }
  });

  app.get("/api/changes", async (c) => {
    captureMessages();
    const snapshot = await o.dashboard.get(c.req.query("refresh") === "1");
    for (const repo of snapshot.repos)
      for (const p of repo.pulls)
        if (p.release)
          changes.track(`${repo.owner}/${repo.name}`, "pull", String(p.number), "human");
    const result = await changesCache.get(c.req.query("refresh") === "1");
    await Promise.allSettled(
      result.changes
        .filter((c) => c.state === "merged" && c.release)
        .map((c) => publications.track(c.repo, c.number as number, c.release)),
    );
    return c.json(result);
  });
}
