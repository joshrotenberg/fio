import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type ChatEvent, ChatRequest, type Status } from "../shared/schema.ts";
import { runCapo } from "./agents/capo.ts";
import type { Store } from "./db.ts";
import type { DashboardCache, GitHub } from "./github.ts";
import { capoSystem } from "./prompts.ts";
import type { ProviderInfo } from "./providers/index.ts";
import type { Provider } from "./providers/types.ts";
import { githubTools } from "./tools.ts";

export type AppOptions = {
  token: string;
  distDir?: string;
  capo: Provider;
  providers: ProviderInfo[];
  github: GitHub;
  dashboard: DashboardCache;
  repos: string[];
};

function setAuthCookie(c: Context, token: string) {
  setCookie(c, "k", token, {
    maxAge: 31536000,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: c.req.url.startsWith("https:"),
  });
}

export function createApp(store: Store, o: AppOptions) {
  const app = new Hono();
  const tools = githubTools(o.github, o.dashboard);
  let login: string | null | undefined;

  // ?k=TOKEN on any URL sets the cookie, so one link signs a device in.
  app.use("*", async (c, next) => {
    const k = c.req.query("k");
    if (o.token && k === o.token) setAuthCookie(c, o.token);
    await next();
  });

  app.post("/api/login", async (c) => {
    const { key } = z
      .object({ key: z.string().default("") })
      .parse(await c.req.json().catch(() => ({})));
    if (o.token && key.trim() !== o.token) return c.json({ error: "wrong key" }, 401);
    setAuthCookie(c, o.token);
    return c.json({ ok: true });
  });

  app.use("/api/*", async (c, next) => {
    if (o.token && c.req.path !== "/api/login") {
      const ok =
        c.req.query("k") === o.token ||
        getCookie(c, "k") === o.token ||
        c.req.header("Authorization") === `Bearer ${o.token}`;
      if (!ok) return c.json({ error: "unauthorized" }, 401);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/api/status", async (c) => {
    if (login === undefined) login = await o.github.login().catch(() => null);
    const status: Status = {
      capo: { provider: o.capo.id, model: o.capo.model, tools: o.capo.capabilities.tools },
      providers: o.providers,
      repos: o.repos,
      messages: store.count(),
      context_tokens: store.contextTokens(),
      github: { configured: o.github.configured, login },
    };
    return c.json(status);
  });

  app.get("/api/messages", (c) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: z.coerce.number().int().optional(),
      })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.message }, 400);
    return c.json({ messages: store.list(q.data) });
  });

  app.get("/api/repos", async (c) => c.json(await o.dashboard.get(c.req.query("refresh") === "1")));

  // One turn of the conversation. Events: user, text, tool_call, tool_result, assistant, error.
  app.post("/api/chat", async (c) => {
    const body = ChatRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const abort = new AbortController();
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => abort.abort());
      const emit = (e: ChatEvent) => {
        void stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
      };
      try {
        await runCapo(
          {
            provider: o.capo,
            tools,
            store,
            system: async () =>
              capoSystem({
                repos: o.repos,
                dashboard: await o.dashboard.get(),
                tools: o.capo.capabilities.tools,
              }),
          },
          body.data.text,
          emit,
          abort.signal,
        );
      } catch (e) {
        if (!abort.signal.aborted) {
          emit({ type: "error", error: e instanceof Error ? e.message : String(e) });
        }
      }
      await stream.writeSSE({ event: "done", data: "" });
    });
  });

  if (o.distDir) {
    app.use("*", serveStatic({ root: o.distDir }));
    app.get("*", serveStatic({ root: o.distDir, path: "index.html" }));
  }
  return app;
}
