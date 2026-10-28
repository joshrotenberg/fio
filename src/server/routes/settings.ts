import type { Context, Hono } from "hono";
import { z } from "zod";
import { RepoSettings, SETTING_KEYS, type SettingKey } from "../../shared/settings.ts";
import type { AppContext } from "./context.ts";

/** Per-repo rules, from the settings page. */
export function settingsRoutes(app: Hono, ctx: Pick<AppContext, "o" | "settings" | "privateOf">) {
  const { o, settings, privateOf } = ctx;
  // --- per-repo rules: read and changed from the settings page, saved at once ---

  const repoName = (c: Context) => {
    const full = `${c.req.param("owner")}/${c.req.param("name")}`;
    return o.repos.list().find((r) => r.toLowerCase() === full.toLowerCase());
  };

  app.get("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    return c.json(settings.view(repo, await privateOf(repo)));
  });

  // {key, value}; a null value resets that key to the default.
  app.put("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    const body = z
      .object({
        key: z.enum(SETTING_KEYS as [SettingKey, ...SettingKey[]]),
        value: z.union([z.string(), z.number(), z.null()]),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const { key, value } = body.data;
    if (value !== null && !RepoSettings.shape[key].safeParse(value).success)
      return c.json({ error: `invalid value for ${key}` }, 400);
    const isPrivate = await privateOf(repo);
    settings.set(repo, key, value as never, { private: isPrivate, by: "page" });
    return c.json(settings.view(repo, isPrivate));
  });

  app.delete("/api/repos/:owner/:name/settings", async (c) => {
    const repo = repoName(c);
    if (!repo) return c.json({ error: "not a repo fio manages" }, 404);
    settings.reset(repo, "page");
    return c.json(settings.view(repo, await privateOf(repo)));
  });
}
