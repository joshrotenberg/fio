import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { nativeCallBudget } from "../src/server/agents/capo.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import {
  ClaudeCodeProvider,
  nativeToolArgs,
  nativeToolEvents,
} from "../src/server/providers/claude-code.ts";
import { type Backend, handle } from "../src/server/providers/mcp-bridge.ts";
import { type Provider, ProviderError, type StreamEvent } from "../src/server/providers/types.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { limitResult } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import { done, FakeGitHub, repo, text } from "./fakes.ts";

describe("mcp bridge", () => {
  const backend: Backend = {
    list: async () => [{ name: "echo", description: "Echoes", input_schema: { type: "object" } }],
    call: async (name, args) =>
      name === "echo"
        ? { content: `echo:${args.what}`, is_error: false }
        : { content: "no", is_error: true },
  };
  it("speaks initialize, tools/list and tools/call", async () => {
    const init = await handle(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      backend,
    );
    expect(init?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
    });
    expect(
      await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, backend),
    ).toBeNull();
    const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, backend);
    expect(list?.result).toEqual({
      tools: [{ name: "echo", description: "Echoes", inputSchema: { type: "object" } }],
    });
    const call = await handle(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { what: "hi" } },
      },
      backend,
    );
    expect(call?.result).toEqual({ content: [{ type: "text", text: "echo:hi" }], isError: false });
    const bad = await handle({ jsonrpc: "2.0", id: 4, method: "nope" }, backend);
    expect(bad?.error).toMatchObject({ code: -32601 });
  });
});

describe("native tool events", () => {
  it("pairs tool_use with tool_result and ignores other servers' tools", () => {
    const pending = new Map();
    expect(
      nativeToolEvents(
        "assistant",
        [
          { type: "tool_use", id: "t1", name: "mcp__fio__get_job", input: { id: "x" } },
          { type: "tool_use", id: "t2", name: "Read", input: {} },
        ],
        pending,
      ),
    ).toEqual([]);
    const events = nativeToolEvents(
      "user",
      [
        { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "the job" }] },
        { type: "tool_result", tool_use_id: "t2", content: "x" },
      ],
      pending,
    );
    expect(events).toEqual([
      {
        type: "tool_done",
        id: "t1",
        name: "get_job",
        input: { id: "x" },
        content: "the job",
        is_error: false,
      },
    ]);
    expect(pending.size).toBe(0);
    const args = nativeToolArgs({ url: "http://capo/api/turns/1", token: "t" });
    expect(args[0]).toBe("--mcp-config");
    expect(JSON.parse(args[1] ?? "{}").mcpServers.fio.env).toEqual({
      FIO_TURN_URL: "http://capo/api/turns/1",
      FIO_TOKEN: "t",
    });
    expect(args.slice(2)).toEqual(["--allowedTools", "mcp__fio__*"]);
  });
});

describe("turn tool endpoints", () => {
  it("expose a turn's tools while the turn runs, and the capo records tool_done events", async () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    const github = new FakeGitHub([repo("fio")]);
    let seenBridge: { url: string; token: string } | undefined;
    const seenEvents: StreamEvent["type"][] = [];
    // A provider that runs a tool through the bridge itself, the way claude -p does through MCP.
    const capo: Provider = {
      id: "native",
      model: "m",
      capabilities: { tools: true, json: false },
      async *stream(req) {
        seenBridge = req.bridge;
        const list = await (
          await app.request(`${req.bridge?.url.replace("http://capo", "")}/tools`, {
            headers: { Authorization: "Bearer t" },
          })
        ).json();
        expect(list.map((t: { name: string }) => t.name)).toContain("repo_dashboard");
        const res = await (
          await app.request(`${req.bridge?.url.replace("http://capo", "")}/tools/list_jobs`, {
            method: "POST",
            headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
            body: JSON.stringify({ input: { limit: 5 } }),
          })
        ).json();
        yield {
          type: "tool_done",
          id: "t1",
          name: "list_jobs",
          input: { limit: 5 },
          content: res.content,
          is_error: res.is_error,
        };
        yield* [text("none running"), done()];
      },
      async json() {
        throw new Error("no");
      },
    };
    const app = createApp(store, {
      token: "t",
      selfUrl: "http://capo",
      capo,
      providers: [],
      github,
      dashboard: new DashboardCache(github, () => ["josh/fio"]),
      repos: new RepoList(store.db, ["josh/fio"]),
      jobs,
      watch: new Watch(store.db, jobs, "josh"),
      actions: new ActionStore(store.db),
      records: new RecordStore(store.db),
      summarizeEvery: 0,
    });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "anything running?" }),
    });
    const body = await res.text();
    expect(seenBridge?.url).toMatch(/^http:\/\/capo\/api\/turns\/[0-9a-f-]{36}$/);
    const kinds = [...body.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
    expect(kinds).toEqual([
      "user",
      "tool_call",
      "assistant",
      "tool_result",
      "text",
      "assistant",
      "done",
    ]);
    const msgs = store.list();
    expect(msgs.map((m) => m.parts.map((p) => p.type).join(","))).toEqual([
      "text",
      "tool_call",
      "tool_result",
      "text",
    ]);
    // The turn is gone afterwards.
    const after = await app.request(`${seenBridge?.url.replace("http://capo", "")}/tools`, {
      headers: { Authorization: "Bearer t" },
    });
    expect(after.status).toBe(404);
    void seenEvents;
  });
});

describe("native subprocess", () => {
  it("fails the stream with a ProviderError when claude cannot start", async () => {
    const p = new ClaudeCodeProvider({ command: "fio-no-such-binary" });
    const run = async () => {
      for await (const _ of p.stream({
        system: "s",
        messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
        tools: [{ name: "t", description: "d", input_schema: { type: "object" } }],
        bridge: { url: "http://x", token: "t" },
      }));
    };
    await expect(run()).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("result cap", () => {
  it("bounds an oversized tool result", () => {
    const out = limitResult("x".repeat(25_000));
    expect(out.length).toBeLessThan(24_100);
    expect(out.endsWith("(truncated)")).toBe(true);
    expect(limitResult("short")).toBe("short");
  });
});

describe("native call budget at the endpoint", () => {
  it("refuses calls past the budget before they run", async () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    const github = new FakeGitHub([repo("fio")]);
    const statuses: boolean[] = [];
    const capo: Provider = {
      id: "native",
      model: "m",
      capabilities: { tools: true, json: false },
      async *stream(req) {
        const base = req.bridge?.url.replace("http://capo", "");
        for (let i = 0; i < nativeCallBudget() + 5; i++) {
          const res = await (
            await app.request(`${base}/tools/enqueue_job`, {
              method: "POST",
              headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
              body: JSON.stringify({
                input: { project: "josh/fio", kind: "shell", input: { command: "true" } },
              }),
            })
          ).json();
          statuses.push(res.is_error);
          yield {
            type: "tool_done",
            id: `t${i}`,
            name: "enqueue_job",
            input: { project: "josh/fio", kind: "shell", input: { command: "true" } },
            content: res.content,
            is_error: res.is_error,
          };
        }
        yield* [done()];
      },
      async json() {
        throw new Error("no");
      },
    };
    const app = createApp(store, {
      token: "t",
      selfUrl: "http://capo",
      capo,
      providers: [],
      github,
      dashboard: new DashboardCache(github, () => ["josh/fio"]),
      repos: new RepoList(store.db, ["josh/fio"]),
      jobs,
      watch: new Watch(store.db, jobs, "josh"),
      actions: new ActionStore(store.db),
      records: new RecordStore(store.db),
      summarizeEvery: 0,
    });
    await (
      await app.request("/api/chat", {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "queue lots" }),
      })
    ).text();
    const budget = nativeCallBudget();
    expect(jobs.list().length).toBe(budget);
    const executed = statuses.filter((e) => !e).length;
    expect(executed).toBe(budget);
    const recorded = store
      .list()
      .flatMap((m) => m.parts.filter((p) => p.type === "tool_call" && p.name === "enqueue_job"));
    // Every executed call is in the transcript, plus the first refused one that ended the stream.
    expect(recorded.length).toBe(budget + 1);
  });
});

const mkApp = (capo: Provider, gh?: FakeGitHub) => {
  const store = new Store(":memory:");
  const jobs = new JobStore(store.db);
  const github = gh ?? new FakeGitHub([repo("fio")]);
  const app = createApp(store, {
    token: "t",
    selfUrl: "http://capo",
    capo,
    providers: [],
    github,
    dashboard: new DashboardCache(github, () => ["josh/fio"]),
    repos: new RepoList(store.db, ["josh/fio"]),
    jobs,
    watch: new Watch(store.db, jobs, "josh"),
    actions: new ActionStore(store.db),
    records: new RecordStore(store.db),
    summarizeEvery: 0,
  });
  return { app, store, jobs };
};

describe("executed calls survive transport failure", () => {
  it("records a call the endpoint ran when the stream fails before reporting it", async () => {
    const ref: { app?: ReturnType<typeof createApp> } = {};
    const capo: Provider = {
      id: "native",
      model: "m",
      capabilities: { tools: true, json: false },
      async *stream(req) {
        const base = req.bridge?.url.replace("http://capo", "");
        await ref.app?.request(`${base}/tools/enqueue_job`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
          body: JSON.stringify({
            input: { project: "josh/fio", kind: "shell", input: { command: "true" } },
          }),
        });
        yield { type: "text", text: "working" };
        throw new ProviderError("native", "claude exited");
      },
      async json() {
        throw new Error("no");
      },
    };
    const { app, store, jobs } = mkApp(capo);
    ref.app = app;
    await (
      await app.request("/api/chat", {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "queue one" }),
      })
    ).text();
    expect(jobs.list().length).toBe(1);
    const parts = store.list().flatMap((m) => m.parts);
    expect(parts.filter((p) => p.type === "tool_call" && p.name === "enqueue_job").length).toBe(1);
    expect(parts.filter((p) => p.type === "tool_result" && p.name === "enqueue_job").length).toBe(
      1,
    );
  });
});

describe("cancellation before the process starts", () => {
  it("does not spawn claude when the signal is already aborted", async () => {
    const p = new ClaudeCodeProvider({ command: "fio-no-such-binary" });
    const ctl = new AbortController();
    ctl.abort();
    const events: StreamEvent["type"][] = [];
    // A spawn would fail with a ProviderError; an aborted signal ends the stream quietly.
    for await (const ev of p.stream({
      system: "s",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "t", description: "d", input_schema: { type: "object" } }],
      bridge: { url: "http://x", token: "t" },
      signal: ctl.signal,
    }))
      events.push(ev.type);
    expect(events).toEqual(["done"]);
  });
});

describe("a call still running when the stream ends", () => {
  it("is recorded once it finishes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started: () => void = () => {};
    const running = new Promise<void>((r) => {
      started = r;
    });
    class Gated extends FakeGitHub {
      override async rest<T>(_path: string): Promise<T> {
        started();
        await gate;
        return {
          title: "t",
          state: "open",
          merged: false,
          head: { sha: "abc", ref: "b", repo: { full_name: "josh/fio" } },
        } as T;
      }
    }
    const ref: { app?: ReturnType<typeof createApp>; call?: Promise<Response> | Response } = {};
    const capo: Provider = {
      id: "native",
      model: "m",
      capabilities: { tools: true, json: false },
      async *stream(req) {
        const base = req.bridge?.url.replace("http://capo", "");
        ref.call = ref.app?.request(`${base}/tools/merge_pull_request`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
          body: JSON.stringify({ input: { repo: "josh/fio", number: 1 } }),
        });
        await running;
        yield { type: "text", text: "working" };
        throw new ProviderError("native", "claude exited");
      },
      async json() {
        throw new Error("no");
      },
    };
    const { app, store } = mkApp(capo, new Gated([repo("fio")]));
    ref.app = app;
    // The stream fails while the tool is open; the tool completes shortly after.
    setTimeout(release, 30);
    await (
      await app.request("/api/chat", {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "merge it" }),
      })
    ).text();
    // The turn waited for the tool, so the record is there when the chat ends.
    const parts = store.list().flatMap((m) => m.parts);
    expect(
      parts.filter((p) => p.type === "tool_call" && p.name === "merge_pull_request").length,
    ).toBe(1);
    expect(
      parts.filter((p) => p.type === "tool_result" && p.name === "merge_pull_request").length,
    ).toBe(1);
  });
});
