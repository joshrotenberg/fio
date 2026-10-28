import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type Attachment, MAX_IMAGE_BYTES } from "../../shared/attachments.ts";
import { type ChatEvent, ChatRequest, ReactionRequest } from "../../shared/schema.ts";
import { type ExecutedCall, nativeCallBudget, runCapo } from "../agents/capo.ts";
import { currentSummary, maybeSummarize } from "../agents/summarize.ts";
import { capoSystem } from "../prompts.ts";
import { mentionedRepos, profileBlock } from "../repoprofile.ts";
import { actionTools, limitResult, startResearchTool, type Tool, writeTools } from "../tools.ts";
import { UploadError } from "../uploads.ts";
import type { AppContext } from "./context.ts";

/** Messages, reactions, uploads, the live turn and its stream, and the turn tools the MCP bridge calls. */
export function chatRoutes(
  app: Hono,
  ctx: Pick<
    AppContext,
    | "store"
    | "o"
    | "research"
    | "tags"
    | "profileOf"
    | "tagged"
    | "uploads"
    | "captureMessages"
    | "indexMessages"
    | "settings"
    | "contextBudget"
    | "self"
    | "confirmAction"
    | "readTools"
  >,
) {
  const {
    store,
    o,
    research,
    tags,
    profileOf,
    tagged,
    uploads,
    captureMessages,
    indexMessages,
    settings,
    contextBudget,
    self,
    confirmAction,
    readTools,
  } = ctx;
  // Turns in progress, for a transport that runs this turn's tools natively through the bridge.
  const turns = new Map<
    string,
    {
      tools: Tool[];
      emit: (e: ChatEvent) => void;
      calls: number;
      maxCalls: number;
      executed: ExecutedCall[];
    }
  >();

  const memoryFor = (text: string) => {
    tags.flush();
    const related = o.records
      .search(text, { limit: 5 })
      .filter((h) => h.kind !== "message" || !text.includes(h.text))
      .map((h) => ({ id: h.id, kind: h.kind, title: h.title, snippet: h.snippet }));
    const byTag = tags
      .search(tags.mentioned(text), 1, 5)
      .filter((h) => h.kind !== "message" && !related.some((r) => `record:${r.id}` === h.key))
      .map((h) => ({
        id: h.key.startsWith("record:") ? h.key.slice(7) : h.key,
        kind: h.kind,
        title: h.title,
        snippet: h.text.slice(0, 600),
      }));
    return {
      summary: store.beforeContext(contextBudget).length
        ? (currentSummary(o.records)?.text ?? null)
        : null,
      related: [...related, ...byTag],
    };
  };
  let summarizing = false;
  const summarizeLater = () => {
    if (summarizing) return;
    summarizing = true;
    maybeSummarize({
      provider: o.capo,
      records: o.records,
      dropped: () => store.beforeContext(contextBudget),
      range: (a, b) => store.range(a, b),
      threshold: o.summarizeEvery,
    })
      .catch((e) => console.error("summarize failed:", e))
      .finally(() => {
        summarizing = false;
      });
  };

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

  app.post("/api/messages/:id/reaction", async (c) => {
    const id = Number(c.req.param("id"));
    const body = ReactionRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const m = Number.isInteger(id) ? store.react(id, body.data.reaction) : undefined;
    return m ? c.json(m) : c.json({ error: `no message ${c.req.param("id")}` }, 404);
  });

  app.post("/api/uploads", bodyLimit({ maxSize: MAX_IMAGE_BYTES + 64 * 1024 }), async (c) => {
    try {
      const form = await c.req.formData();
      const files = form.getAll("file");
      if (files.length !== 1 || !(files[0] instanceof File))
        return c.json({ error: "Choose one file to upload." }, 400);
      return c.json({ attachment: await uploads.save(files[0]) }, 201);
    } catch (e) {
      if (e instanceof UploadError || e instanceof TypeError)
        return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  app.get("/api/uploads/:id", async (c) => {
    const file = await uploads.read(c.req.param("id"));
    if (!file) return c.json({ error: "not found" }, 404);
    c.header("Content-Type", file.attachment.media_type);
    c.header("X-Content-Type-Options", "nosniff");
    const disposition = file.attachment.type === "image" ? "inline" : "attachment";
    c.header(
      "Content-Disposition",
      `${disposition}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.attachment.name).replace(/'/g, "%27")}`,
    );
    return c.body(new Uint8Array(file.content));
  });

  // One turn of the conversation. Events: user, text, tool_call, tool_result, assistant, error.
  // The one turn in progress. It runs on its own: a client that disconnects (a phone that
  // locks, a tab in the background) only stops listening, and any client can attach again and
  // receive every event of the turn from the start. Only POST /api/chat/stop cancels it.
  type Live = {
    id: string;
    started_at: number;
    events: ChatEvent[];
    listeners: Set<() => void>;
    done: boolean;
    abort: AbortController;
  };
  let live: Live | null = null;

  const startTurn = (input: z.infer<typeof ChatRequest>, attachments: Attachment[]): Live => {
    const t: Live = {
      id: randomUUID(),
      started_at: Date.now(),
      events: [],
      listeners: new Set(),
      done: false,
      abort: new AbortController(),
    };
    live = t;
    const emit = (e: ChatEvent) => {
      t.events.push(e);
      for (const wake of t.listeners) wake();
    };
    // Cards proposed in this turn wait for the person's next message to be confirmed.
    const proposed = new Set<string>();
    const onProposal = (id: string) => {
      proposed.add(id);
      const a = o.actions.get(id);
      if (a)
        emit({
          type: "proposal",
          id: a.id,
          kind: a.kind,
          summary: a.summary,
          input: a.input,
          tags: tagged("action", a).tags,
        });
    };
    const tools = [
      ...readTools,
      ...writeTools(o.actions, o.github, o.repos, o.jobs, onProposal, settings),
      startResearchTool(research, o.jobs, o.actions, onProposal),
      ...actionTools(o.actions, (id) => confirmAction(id, false), proposed),
    ];
    const maxCalls = nativeCallBudget();
    const executed: ExecutedCall[] = [];
    turns.set(t.id, { tools, emit, calls: 0, maxCalls, executed });
    void (async () => {
      try {
        await runCapo(
          {
            provider: o.capo,
            uploads,
            attachments,
            tools,
            bridge: o.selfUrl
              ? { url: `${o.selfUrl}/api/turns/${t.id}`, token: o.token }
              : undefined,
            maxNativeCalls: maxCalls,
            executed,
            store,
            contextBudget,
            system: async (text) =>
              capoSystem({
                repos: o.repos.list(),
                dashboard: await o.dashboard.get(),
                tools: o.capo.capabilities.tools,
                // With the running build, so the capo can say what is deployed.
                self: o.build ? { ...self(), build: await o.build.status() } : self(),
                memory: memoryFor(text),
                profiles: mentionedRepos(text, o.repos.list()).flatMap((r) => {
                  const p = profileOf(r);
                  return p ? [profileBlock(p)] : [];
                }),
              }),
          },
          input,
          emit,
          t.abort.signal,
        );
      } catch (e) {
        if (!t.abort.signal.aborted)
          emit({ type: "error", error: e instanceof Error ? e.message : String(e) });
      }
      turns.delete(t.id);
      t.done = true;
      for (const wake of t.listeners) wake();
      if (live === t) live = null;
      captureMessages();
      indexMessages();
      if (!o.summarizeEvery || o.summarizeEvery > 0) summarizeLater();
    })();
    return t;
  };

  /** Send a turn's events from the first one, then live ones, until it is done or the client goes. */
  const follow = (c: Context, t: Live) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      let wake: (() => void) | null = null;
      const poke = () => wake?.();
      t.listeners.add(poke);
      stream.onAbort(() => {
        closed = true;
        poke();
      });
      // A comment-free ping now and then keeps proxies and phones from calling the stream idle.
      const ping = setInterval(
        () => void stream.writeSSE({ event: "ping", data: "" }).catch(() => {}),
        15_000,
      );
      let i = 0;
      try {
        while (!closed) {
          while (i < t.events.length && !closed) {
            const e = t.events[i++] as ChatEvent;
            await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
          }
          if (t.done || closed) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        if (!closed) await stream.writeSSE({ event: "done", data: "" });
      } catch {
        // The client went away mid-write; the turn carries on without it.
      } finally {
        clearInterval(ping);
        t.listeners.delete(poke);
      }
    });

  app.post("/api/chat", async (c) => {
    const body = ChatRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    if (body.data.reply_to && !store.get(body.data.reply_to))
      return c.json({ error: `no message ${body.data.reply_to} to reply to` }, 400);
    let attachments: Attachment[];
    try {
      attachments = await Promise.all(
        (body.data.attachments ?? []).map((id) => uploads.resolve(id)),
      );
    } catch (e) {
      if (e instanceof UploadError) return c.json({ error: e.message }, 400);
      throw e;
    }
    if (live && !live.done) {
      return c.json({ error: "A reply is still being written.", turn_id: live.id }, 409);
    }
    return follow(c, startTurn(body.data, attachments));
  });

  // Attach to the turn in progress, from its first event; 204 when there is none.
  app.get("/api/chat/stream", (c) => (live ? follow(c, live) : c.body(null, 204)));

  app.post("/api/chat/stop", (c) => {
    const t = live;
    if (!t || t.done) return c.json({ stopped: false });
    t.abort.abort();
    return c.json({ stopped: true, turn_id: t.id });
  });

  // --- turn tools: what the MCP bridge calls on behalf of claude -p ---

  app.get("/api/turns/:id/tools", (c) => {
    const t = turns.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such turn" }, 404);
    return c.json(t.tools.map((x) => x.spec));
  });

  app.post("/api/turns/:id/tools/:name", async (c) => {
    const t = turns.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such turn" }, 404);
    const tool = t.tools.find((x) => x.spec.name === c.req.param("name"));
    if (!tool) return c.json({ error: `no tool ${c.req.param("name")}` }, 404);
    const body = z
      .object({ input: z.record(z.string(), z.unknown()).default({}) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    // Reserve the call before it runs, so a call past the budget has no side effects.
    if (++t.calls > t.maxCalls)
      return c.json({
        content: "tool-call budget for this turn is used up; answer with what you have",
        is_error: true,
      });
    // The ledger entry exists before the call runs, so the capo can wait for it and record it
    // even if the stream has already ended.
    const entry: ExecutedCall = {
      name: tool.spec.name,
      input: body.data.input,
      content: "",
      is_error: false,
    };
    t.executed.push(entry);
    entry.pending = (async () => {
      try {
        entry.content = limitResult(await tool.run(body.data.input));
      } catch (e) {
        entry.content = e instanceof Error ? e.message : String(e);
        entry.is_error = true;
      }
    })();
    await entry.pending;
    entry.pending = undefined;
    const { content, is_error } = entry;
    return c.json({ content, is_error });
  });

  return {
    /** The turn in progress, for the status. */
    turn: () => (live && !live.done ? { id: live.id, started_at: live.started_at } : null),
  };
}
