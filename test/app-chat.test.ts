import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contextBudgetFrom } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { build, sse } from "./app-harness.ts";
import { call, done, FakeProvider, text } from "./fakes.ts";

describe("app", () => {
  it("persists authenticated uploads and sends their contents while storing only references", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-uploads-"));
    const path = join(dir, "fio.db");
    let store = new Store(path);
    const provider = new FakeProvider([
      [text("Seen."), done()],
      [text("Still here."), done()],
    ]);
    const options = { token: "secret", provider, uploadsDir: join(dir, "uploads") };
    let app = build({ ...options, store }).app;
    const headers = { Authorization: "Bearer secret" };
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGd8AAAAASUVORK5CYII=",
      "base64",
    );
    const upload = (file: File, auth: Record<string, string> = headers) => {
      const form = new FormData();
      form.append("file", file);
      return app.request("/api/uploads", { method: "POST", headers: auth, body: form });
    };
    const chat = (body: unknown) =>
      app.request("/api/chat", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      expect(
        (await upload(new File(["hello"], "note.txt", { type: "text/plain" }), {})).status,
      ).toBe(401);
      const imageResponse = await upload(new File([png], "image.png", { type: "image/png" }));
      expect(imageResponse.status).toBe(201);
      const image = (await imageResponse.json()).attachment;
      const doc = (
        await (await upload(new File(["hello café"], "résumé.txt", { type: "text/plain" }))).json()
      ).attachment;
      expect((await app.request(`/api/uploads/${image.id}`)).status).toBe(401);
      await sse(await chat({ text: "", attachments: [image.id, doc.id] }));
      expect(provider.requests[0]?.messages[0]?.parts).toEqual([
        { type: "text", text: "" },
        { ...image, data: png.toString("base64") },
        { ...doc, data: "hello café" },
      ]);
      expect(store.list()[0]?.parts).toEqual([{ type: "text", text: "" }, image, doc]);
      expect(JSON.stringify(store.list())).not.toContain("hello café");
      store.close();
      store = new Store(path);
      app = build({ ...options, store }).app;
      expect(
        (await (await app.request("/api/messages", { headers })).json()).messages[0].parts,
      ).toHaveLength(3);
      const download = await app.request(`/api/uploads/${doc.id}`, { headers });
      expect(download.headers.get("content-type")).toBe("text/plain");
      expect(download.headers.get("x-content-type-options")).toBe("nosniff");
      expect(download.headers.get("cache-control")).toBe("no-store");
      expect(await download.text()).toBe("hello café");
      expect(
        Buffer.from(
          await (await app.request(`/api/uploads/${image.id}`, { headers })).arrayBuffer(),
        ),
      ).toEqual(png);
      await sse(await chat({ text: "remember?" }));
      expect(provider.requests[1]?.messages[0]?.parts[2]).toEqual({ ...doc, data: "hello café" });
      for (const file of [
        new File(["bad"], "fake.png", { type: "image/png" }),
        new File(["pdf"], "file.pdf", { type: "application/pdf" }),
        new File([new Uint8Array([0, 255])], "bad.txt", { type: "text/plain" }),
        new File(["x".repeat(256 * 1024 + 1)], "large.txt", { type: "text/plain" }),
        new File([], "empty.txt", { type: "text/plain" }),
      ])
        expect((await upload(file)).status).toBe(400);
      expect(
        (
          await upload(
            new File([new Uint8Array(6 * 1024 * 1024)], "huge.png", { type: "image/png" }),
          )
        ).status,
      ).toBe(413);
      const before = store.count();
      for (const body of [
        { text: "" },
        { text: "", attachments: ["../../secret"] },
        { text: "", attachments: ["00000000-0000-4000-8000-000000000000"] },
        { text: "", attachments: Array(5).fill(image.id) },
      ])
        expect((await chat(body)).status).toBe(400);
      expect(store.count()).toBe(before);
      rmSync(join(dir, "uploads", image.id));
      symlinkSync(join(dir, "fio.db"), join(dir, "uploads", image.id));
      expect((await app.request(`/api/uploads/${image.id}`, { headers })).status).toBe(404);
      expect((await app.request("/api/uploads/..%2Ffio.db", { headers })).status).toBe(404);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("limits a turn's conversation to FIO_CONTEXT_BUDGET and reports it in status", async () => {
    expect(contextBudgetFrom({})).toBe(60_000);
    expect(contextBudgetFrom({ FIO_CONTEXT_BUDGET: "30000" })).toBe(30_000);
    expect(contextBudgetFrom({ FIO_CONTEXT_BUDGET: "lots" })).toBe(60_000);
    expect(contextBudgetFrom({ FIO_CONTEXT_BUDGET: "0" })).toBe(60_000);
    const { app, store, capo } = build({
      contextBudget: contextBudgetFrom({ FIO_CONTEXT_BUDGET: "30000" }),
    });
    // 100 messages of about 1000 tokens each: 100k tokens of conversation.
    for (let i = 0; i < 100; i++)
      store.add(i % 2 ? "assistant" : "user", [{ type: "text", text: `${i} ${"x".repeat(4000)}` }]);
    await sse(
      await app.request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "go" }),
      }),
    );
    const sent = capo.requests[0]?.messages ?? [];
    const tokens = sent.reduce((n, m) => n + JSON.stringify(m.parts).length / 4, 0);
    expect(tokens).toBeGreaterThan(25_000);
    expect(tokens).toBeLessThanOrEqual(30_000);
    const status = await (await app.request("/api/status")).json();
    expect(status.context_budget).toBe(30_000);
    expect(status.context_tokens).toBeGreaterThan(100_000);
  });

  it("streams a turn and persists it", async () => {
    const provider = new FakeProvider([
      [call("c1", "repo_dashboard", {}), done("tool_calls")],
      [text("fio has 3 open issues"), done()],
    ]);
    const { app, store } = build({ provider });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "how is fio?" }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = await sse(res);
    expect(events.map((e) => e.event)).toEqual([
      "user",
      "tool_call",
      "assistant",
      "tool_result",
      "text",
      "assistant",
      "done",
    ]);
    expect(store.count()).toBe(4);
    const list = await (await app.request("/api/messages")).json();
    expect(list.messages).toHaveLength(4);
    // The system prompt carried the dashboard snapshot.
    expect(provider.requests[0]?.system).toContain("josh/fio: 3 open issues");
  });

  it("rejects an empty message", async () => {
    const { app } = build();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "  " }),
    });
    expect(res.status).toBe(400);
  });
});

describe("replies", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("stores reply_to and rejects a reply to a message that does not exist", async () => {
    const { app, store } = build();
    const first = store.add("assistant", [{ type: "text", text: "earlier" }]);
    const ok = await app.request("/api/chat", post({ text: "about that", reply_to: first.id }));
    await sse(ok);
    expect(store.list().find((m) => m.role === "user")?.reply_to).toBe(first.id);
    const bad = await app.request("/api/chat", post({ text: "about that", reply_to: 999 }));
    expect(bad.status).toBe(400);
  });

  it("sets and clears a reaction on a message", async () => {
    const { app, store } = build();
    const m = store.add("assistant", [{ type: "text", text: "earlier" }]);
    const on = await app.request(`/api/messages/${m.id}/reaction`, post({ reaction: "+1" }));
    expect(on.status).toBe(200);
    expect(((await on.json()) as { reaction: string }).reaction).toBe("+1");
    const listed = (await (await app.request("/api/messages")).json()) as {
      messages: { reaction: string | null }[];
    };
    expect(listed.messages[0]?.reaction).toBe("+1");
    await app.request(`/api/messages/${m.id}/reaction`, post({ reaction: null }));
    expect(store.get(m.id)?.reaction).toBeNull();
    expect(
      (await app.request(`/api/messages/${m.id}/reaction`, post({ reaction: "heart" }))).status,
    ).toBe(400);
    expect((await app.request("/api/messages/999/reaction", post({ reaction: "+1" }))).status).toBe(
      404,
    );
  });

  it("persists dashboard context, streams it, and gives it to the capo and records index", async () => {
    const { app, capo, store, records } = build();
    const context = {
      title: "josh/fio#7: feat: thing",
      text: "Repo: josh/fio\nKind: pull request\nChecks failed\n<https://github.com/josh/fio/pull/7>",
    };
    const events = await sse(
      await app.request("/api/chat", post({ text: "What are our options?", context })),
    );
    expect(events[0]?.data).toMatchObject({ message: { context } });
    const list = await (await app.request("/api/messages")).json();
    expect(list.messages[0].context).toEqual(context);
    const prompt = JSON.stringify(capo.requests[0]?.messages);
    expect(prompt).toContain(context.title);
    expect(prompt).toContain("Checks failed");
    expect(prompt).toContain("https://github.com/josh/fio/pull/7");
    expect(records.search("failed")[0]?.text).toContain(context.title);
    expect(store.get(1)?.parts).toEqual([{ type: "text", text: "What are our options?" }]);
  });

  it("rejects malformed or oversized dashboard snapshots before starting a turn", async () => {
    const { app, store } = build();
    for (const context of [
      { title: "", text: "item" },
      { title: "item", text: "x".repeat(12001) },
    ]) {
      expect((await app.request("/api/chat", post({ text: "discuss", context }))).status).toBe(400);
    }
    expect(store.count()).toBe(0);
  });
});

describe("self knowledge", () => {
  it("puts the architecture, failures and proposals in the capo's system prompt and builds a self review", async () => {
    const provider = new FakeProvider([[text("ok"), done()]]);
    const { app, jobs } = build({ provider });
    const failed = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    jobs.claim("mac", {
      place: "local",
      kinds: ["shell"],
      credentials: [],
      repos: [],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(failed.id, { error: "exit 1: boom" });
    await sse(
      await app.request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      }),
    );
    const system = provider.requests[0]?.system ?? "";
    expect(system).toContain("About fio itself");
    expect(system).toContain("shell on josh/fio");
    expect(system).toContain("boom");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toContain("approve_work");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toContain("propose_issue");

    const review = await (await app.request("/api/self-review", { method: "POST" })).json();
    expect(review).toMatchObject({ kind: "subagent", project: "josh/fio", status: "queued" });
    expect(String(review.input.prompt)).toContain("Recent failed jobs:");
    expect(String(review.input.prompt)).toContain("File issue:");
  });
});

describe("firstLine", () => {
  it("turns a zod error array into its messages and flattens other errors", async () => {
    const { firstLine } = await import("../src/server/selfreview.ts");
    expect(
      firstLine(
        '[{"code":"invalid_type","path":["repo"],"message":"Invalid input: expected string"}]',
      ),
    ).toBe("Invalid input: expected string");
    expect(firstLine("exit 1: boom\nmore\nlines")).toBe("exit 1: boom more lines");
  });
});

describe("records in the turn", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("retrieves related records into the prompt, indexes the turn, and serves search", async () => {
    const provider = new FakeProvider([
      [text("noted"), done()],
      [text("ok"), done()],
    ]);
    const { app, records, jobs } = build({ provider });
    records.add({
      kind: "research",
      title: "Tailscale serve for the PWA",
      text: "Tailscale Serve gives HTTPS on the tailnet; the service worker needs it.",
    });
    await sse(
      await app.request(
        "/api/chat",
        post({ text: "how do I get https for the pwa on the tailnet?" }),
      ),
    );
    const system = provider.requests[0]?.system ?? "";
    expect(system).toContain("Related records");
    expect(system).toContain("Tailscale serve for the PWA");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toContain("write_note");
    // The turn's messages are indexed and searchable, and a finished job's report too.
    expect(
      records
        .list({ kind: "message" })
        .map((r) => r.text)
        .sort(),
    ).toEqual(["how do I get https for the pwa on the tailnet?", "noted"]);
    const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input: {}, needs: {} });
    jobs.claim("mac", {
      place: "local",
      kinds: ["shell"],
      credentials: [],
      repos: [],
      max_jobs: 1,
      running: 0,
      cpus: 1,
      free_mb: 1,
      wait_ms: 0,
    });
    jobs.finish(j.id, {
      result: {
        done: "ran the checks, all green",
        next: "",
        blockers: "",
        decisions: "kept the old config",
        snippet: "",
        attention: [],
        artifacts: { commits: [], prs: [], files: [] },
      },
    });
    expect(records.search("checks green").map((h) => h.kind)).toEqual(["job_report"]);
    const res = await (await app.request("/api/records?q=tailscale")).json();
    expect(res.records.map((r: { title: string }) => r.title)).toEqual([
      "Tailscale serve for the PWA",
    ]);
    expect(res.total).toBe(4);
    const status = await (await app.request("/api/status")).json();
    expect(status).toMatchObject({ records: 4, summarized: 0 });
  });
});
