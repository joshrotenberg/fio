import type { Hono } from "hono";
import type { Status } from "../../shared/schema.ts";
import { currentSummary } from "../agents/summarize.ts";
import type { AppOptions } from "../app.ts";
import type { Store } from "../db.ts";
import { OutputFiles } from "../outputs.ts";

/** Status (the capo, providers, GitHub identity, the running build) and the Outputs panel. */
export function registerConnectorRoutes(
  app: Hono,
  o: Pick<
    AppOptions,
    "capo" | "providers" | "github" | "repos" | "records" | "build" | "outputsDir" | "pause"
  >,
  d: {
    store: Store;
    /** The turn in progress, if any. */
    currentTurn: () => Status["turn"];
  },
) {
  const { store, currentTurn } = d;
  const outputs = new OutputFiles(o.outputsDir);

  let githubIdentity: Status["github"] = {
    configured: o.github.configured,
    login: null,
    scopes: null,
    error: null,
  };
  let identityExpires = 0;
  let identityPending: Promise<void> | undefined;
  const refreshIdentity = () => {
    identityPending ??= (async () => {
      try {
        const identity = o.github.identity
          ? await o.github.identity()
          : { login: await o.github.login(), scopes: null };
        githubIdentity = { configured: o.github.configured, ...identity, error: null };
      } catch (e) {
        githubIdentity = { ...githubIdentity, error: e instanceof Error ? e.message : String(e) };
      } finally {
        identityExpires = Date.now() + 60_000;
        identityPending = undefined;
      }
    })();
    return identityPending;
  };

  app.get("/api/status", async (c) => {
    if (Date.now() >= identityExpires || c.req.query("refresh") === "1") await refreshIdentity();
    const status: Status = {
      capo: { provider: o.capo.id, model: o.capo.model, tools: o.capo.capabilities.tools },
      providers: o.providers,
      repos: o.repos.list(),
      messages: store.count(),
      context_tokens: store.contextTokens(),
      summarized: currentSummary(o.records)?.upTo ?? 0,
      turn: currentTurn(),
      records: o.records.count(),
      github: githubIdentity,
      build: o.build ? await o.build.status() : null,
      pause: o.pause?.state() ?? null,
    };
    return c.json(status);
  });

  app.get("/api/outputs", async (c) => {
    try {
      return c.json({ outputs: await outputs.list(), error: null });
    } catch (e) {
      return c.json({ outputs: [], error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/outputs/download", async (c) => {
    const path = c.req.query("path") ?? "";
    const content = await outputs.read(path);
    if (content === null) return c.json({ error: "not found" }, 404);
    c.header("Content-Type", "application/octet-stream");
    c.header(
      "Content-Disposition",
      `attachment; filename="output"; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1) ?? "output").replace(/'/g, "%27")}`,
    );
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(new Uint8Array(content));
  });
}
