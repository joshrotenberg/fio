import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import type { Provider, StreamEvent } from "../src/server/providers/types.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { Watch } from "../src/server/watch.ts";
import { FakeGitHub } from "./fakes.ts";

/** A provider that writes one word, then waits for the test to let it finish. */
function gated() {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const provider: Provider = {
    id: "gated",
    model: "g",
    capabilities: { tools: false, json: false },
    async *stream(req): AsyncIterable<StreamEvent> {
      yield { type: "text", text: "Thinking" };
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          req.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
      ]);
      yield { type: "text", text: " done." };
      yield { type: "done", stop: "end", usage: { input_tokens: 1, output_tokens: 1 } };
    },
    async json() {
      throw new Error("no");
    },
  };
  return { provider, release };
}

function build(provider: Provider) {
  const store = new Store(":memory:");
  const jobs = new JobStore(store.db);
  const github = new FakeGitHub([]);
  const app = createApp(store, {
    token: "",
    capo: provider,
    providers: [],
    github,
    dashboard: new DashboardCache(github, () => []),
    repos: new RepoList(store.db, []),
    jobs,
    watch: new Watch(store.db, jobs, "josh"),
    actions: new ActionStore(store.db),
    records: new RecordStore(store.db),
    summarizeEvery: 0,
  });
  return { app, store };
}

const post = (text: string, signal?: AbortSignal) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text }),
  signal,
});

const events = (body: string) => [...body.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
const tick = () => new Promise((r) => setTimeout(r, 20));

describe("a turn independent of its connection", () => {
  it("keeps running after the client drops, and anyone can attach and get the whole turn", async () => {
    const { provider, release } = gated();
    const { app, store } = build(provider);
    const client = new AbortController();
    const first = await app.request("/api/chat", post("hello", client.signal));
    const reader = first.body?.getReader();
    await reader?.read();
    client.abort();
    await reader?.cancel().catch(() => {});
    await tick();

    const status = await (await app.request("/api/status")).json();
    expect(status.turn?.id).toBeTruthy();
    // Another message while the turn runs is refused, not started in parallel.
    expect((await app.request("/api/chat", post("again"))).status).toBe(409);

    const attached = app.request("/api/chat/stream");
    await tick();
    release();
    const body = await (await attached).text();
    expect(events(body)).toEqual(["user", "text", "text", "assistant", "done"]);
    const texts = store
      .list()
      .map((m) => m.parts.map((p) => ("text" in p ? p.text : p.type)).join(""));
    expect(texts).toEqual(["hello", "Thinking done."]);
    expect((await (await app.request("/api/status")).json()).turn).toBeNull();
    expect((await app.request("/api/chat/stream")).status).toBe(204);
  });

  it("stops only when asked", async () => {
    const { provider } = gated();
    const { app, store } = build(provider);
    const res = app.request("/api/chat", post("hello"));
    await tick();
    expect(await (await app.request("/api/chat/stop", { method: "POST" })).json()).toMatchObject({
      stopped: true,
    });
    const body = await (await res).text();
    expect(events(body).at(-1)).toBe("done");
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Thinking\n\n(stopped before the reply finished)",
    });
    expect(await (await app.request("/api/chat/stop", { method: "POST" })).json()).toEqual({
      stopped: false,
    });
  });
});
