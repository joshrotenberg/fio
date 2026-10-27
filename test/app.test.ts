import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { contextBudgetFrom, createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { jobTools } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { call, done, FakeGitHub, FakeProvider, pull, repo, text } from "./fakes.ts";

function build(
  o: {
    token?: string;
    provider?: FakeProvider;
    github?: FakeGitHub;
    store?: Store;
    outputsDir?: string;
    uploadsDir?: string;
    contextBudget?: number;
  } = {},
) {
  const store = o.store ?? new Store(":memory:");
  const github = o.github ?? new FakeGitHub([repo("fio"), repo("parole")]);
  const capo = o.provider ?? new FakeProvider([[text("hello"), done()]]);
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const actions = new ActionStore(store.db);
  const records = new RecordStore(store.db, {
    notesDir: o.outputsDir ? join(o.outputsDir, "notes") : undefined,
  });
  const repos = new RepoList(store.db, ["josh/fio", "josh/parole"]);
  const app = createApp(store, {
    token: o.token ?? "",
    jobs,
    watch,
    actions,
    records,
    outputsDir: o.outputsDir,
    uploadsDir: o.uploadsDir,
    summarizeEvery: 0,
    contextBudget: o.contextBudget,
    capo,
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, () => repos.list()),
    repos,
  });
  return { app, store, github, capo, jobs, actions, records, repos };
}

async function sse(res: Response): Promise<{ event: string; data: unknown }[]> {
  const body = await res.text();
  return body
    .split("\n\n")
    .filter((c) => c.trim())
    .map((chunk) => ({
      event: /^event: (.*)$/m.exec(chunk)?.[1] ?? "",
      data: JSON.parse(/^data: (.*)$/m.exec(chunk)?.[1] || "null"),
    }));
}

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

  it("lists write_note files and downloads bytes behind authentication", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-outputs-"));
    const provider = new FakeProvider([
      [
        call("note", "write_note", { title: "Design notes", text: "A saved decision." }),
        done("tool_calls"),
      ],
      [text("Saved."), done()],
    ]);
    const { app, store } = build({ token: "secret", provider, outputsDir: join(dir, "outputs") });
    try {
      const auth = { Authorization: "Bearer secret" };
      expect((await app.request("/api/outputs")).status).toBe(401);
      expect((await app.request("/api/outputs/download?path=notes/test.md")).status).toBe(401);
      expect(await (await app.request("/api/outputs", { headers: auth })).json()).toEqual({
        outputs: [],
        error: null,
      });
      await sse(
        await app.request("/api/chat", {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Keep these notes" }),
        }),
      );
      mkdirSync(join(dir, "outputs", "drafts"));
      writeFileSync(join(dir, "outputs", "drafts", "résumé #1.txt"), "Draft text");
      writeFileSync(join(dir, "secret"), "private");
      symlinkSync(join(dir, "secret"), join(dir, "outputs", "secret-link"));
      symlinkSync(dir, join(dir, "outputs", "dir-link"));
      const listing = await (await app.request("/api/outputs", { headers: auth })).json();
      expect(listing.error).toBeNull();
      expect(listing.outputs).toHaveLength(2);
      const note = listing.outputs.find((f: { path: string }) => f.path.startsWith("notes/"));
      const file = await app.request(note.download_url, { headers: auth });
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("application/octet-stream");
      expect(file.headers.get("content-disposition")).toContain("attachment;");
      expect(file.headers.get("cache-control")).toBe("no-store");
      expect(await file.text()).toContain("A saved decision.");
      const draft = listing.outputs.find((f: { path: string }) => f.path.startsWith("drafts/"));
      const download = await app.request(draft.download_url, { headers: auth });
      expect(download.headers.get("content-disposition")).toContain("r%C3%A9sum%C3%A9%20%231.txt");
      expect(await download.text()).toBe("Draft text");
      for (const path of [
        "../secret",
        "/secret",
        "drafts/../../secret",
        "secret-link",
        "dir-link/secret",
        "notes",
        "missing",
        "notes\\secret",
        "a\u0000b",
      ]) {
        expect(
          (
            await app.request(`/api/outputs/download?path=${encodeURIComponent(path)}`, {
              headers: auth,
            })
          ).status,
        ).toBe(404);
      }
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

  it("caches connector identity, reports failures, and retries on refresh", async () => {
    const { app, github } = build();
    const identity = vi.fn().mockResolvedValue({ login: "josh", scopes: ["repo", "read:org"] });
    Object.assign(github, { identity });
    const read = async (refresh = false) =>
      (await app.request(`/api/status${refresh ? "?refresh=1" : ""}`)).json();
    expect((await read()).github).toEqual({
      configured: true,
      login: "josh",
      scopes: ["repo", "read:org"],
      error: null,
    });
    await read();
    expect(identity).toHaveBeenCalledTimes(1);
    identity.mockRejectedValueOnce(new Error("GitHub 401 for /user"));
    expect((await read(true)).github).toMatchObject({
      login: "josh",
      error: "GitHub 401 for /user",
    });
    identity.mockResolvedValueOnce({ login: "new-login", scopes: null });
    expect((await read(true)).github).toMatchObject({
      login: "new-login",
      scopes: null,
      error: null,
    });
  });

  it("requires the token when one is set, by query, cookie, or bearer", async () => {
    const { app } = build({ token: "secret" });
    expect((await app.request("/api/status")).status).toBe(401);
    expect((await app.request("/api/changes")).status).toBe(401);
    expect((await app.request("/api/status?k=secret")).status).toBe(200);
    expect(
      (await app.request("/api/status", { headers: { Authorization: "Bearer secret" } })).status,
    ).toBe(200);
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "secret" }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("k=secret");
  });

  it("reports status and the repos dashboard, cached across calls", async () => {
    const { app, github } = build();
    const status = await (await app.request("/api/status")).json();
    expect(status).toMatchObject({
      capo: { provider: "fake", model: "fake-1", tools: true },
      repos: ["josh/fio", "josh/parole"],
      messages: 0,
      github: { configured: true, login: "josh" },
    });
    const d1 = await (await app.request("/api/repos")).json();
    expect(d1.repos.map((r: { name: string }) => r.name)).toEqual(["fio", "parole"]);
    await app.request("/api/repos");
    expect(github.calls.filter((c) => c.startsWith("dashboard"))).toHaveLength(1);
    await app.request("/api/repos?refresh=1");
    expect(github.calls.filter((c) => c.startsWith("dashboard"))).toHaveLength(2);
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

describe("jobs endpoints", () => {
  const post = (_path: string, body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const claim = {
    place: "local",
    kinds: ["shell"],
    credentials: ["gh"],
    repos: ["josh/fio"],
    max_jobs: 1,
    running: 0,
    wait_ms: 500,
  };

  it("enqueues, claims, streams events, and finishes a job", async () => {
    const { app, jobs } = build();
    const created = await app.request(
      "/api/jobs",
      post("/api/jobs", { project: "josh/fio", kind: "shell", input: { command: "ls" } }),
    );
    expect(created.status).toBe(201);
    const job = await created.json();
    const claimed = await (await app.request("/api/workers/mac/claim", post("", claim))).json();
    expect(claimed.job.id).toBe(job.id);
    expect((await app.request("/api/workers")).status).toBe(200);
    expect(jobs.workers()[0]).toMatchObject({ id: "mac", kinds: ["shell"] });
    const added = await (
      await app.request(
        `/api/jobs/${job.id}/events`,
        post("", {
          events: [
            { type: "progress", text: "one" },
            { type: "text", text: "two" },
          ],
        }),
      )
    ).json();
    expect(added).toEqual({ added: 2 });
    const finished = await (
      await app.request(
        `/api/jobs/${job.id}/finish`,
        post("", { result: { done: "listed files" } }),
      )
    ).json();
    expect(finished).toMatchObject({
      status: "done",
      result: { done: "listed files", attention: [] },
    });
    const detail = await (await app.request(`/api/jobs/${job.id}?after=1`)).json();
    expect(detail.events.map((e: { text: string }) => e.text)).toEqual(["two"]);
    const again = await app.request(`/api/jobs/${job.id}/finish`, post("", { error: "late" }));
    expect(again.status).toBe(409);
    const list = await (await app.request("/api/jobs?status=done")).json();
    expect(list.jobs).toHaveLength(1);
  });

  it("shares worker details with chat, validates metadata, and wakes a poll for restart", async () => {
    const { app, jobs } = build({ token: "secret" });
    expect((await app.request("/api/workers")).status).toBe(401);
    const auth = { Authorization: "Bearer secret" };
    const request = (path: string, body: unknown) =>
      app.request(path, {
        ...post("", body),
        headers: { ...auth, "Content-Type": "application/json" },
      });
    const declaration = {
      ...claim,
      control_version: 1,
      wait_ms: 0,
      details: {
        name: "Mac",
        started_at: Date.now() - 1000,
        versions: { codex: "codex 1.0", token: "do not expose" },
        secret: "do not expose",
      },
    };
    await request("/api/workers/mac/claim", declaration);
    const apiView = await (await app.request("/api/workers", { headers: auth })).json();
    expect(apiView.workers[0]).toMatchObject({
      state: "idle",
      details: { name: "Mac", versions: { codex: "codex 1.0" } },
    });
    expect(JSON.stringify(apiView)).not.toContain("do not expose");
    const tool = jobTools(jobs).find((t) => t.spec.name === "list_workers");
    if (!tool) throw new Error("list_workers is missing");
    const chatView = JSON.parse(await tool.run({}));
    expect(chatView.workers[0]).toMatchObject({
      ...apiView.workers[0],
      uptime_ms: expect.any(Number),
      recent: { ...apiView.workers[0].recent, since: expect.any(Number) },
    });
    const waiting = request("/api/workers/mac/claim", { ...declaration, wait_ms: 2000 });
    await new Promise((r) => setTimeout(r, 20));
    expect((await request("/api/workers/mac/restart", { request: true })).status).toBe(202);
    expect(await (await waiting).json()).toEqual({ job: null, restart: true });
    expect(jobs.workerViews()[0]?.state).toBe("updating");
    expect((await request("/api/workers/mac/restart", {})).status).toBe(400);
    expect((await request("/api/workers/missing/restart", { request: true })).status).toBe(409);
    expect(
      (await app.request("/api/workers/mac/restart", post("", { request: true }))).status,
    ).toBe(401);
  });

  it("holds a claim open until a matching job is enqueued", async () => {
    const { app } = build();
    const waiting = app.request("/api/workers/mac/claim", post("", { ...claim, wait_ms: 2000 }));
    await new Promise((r) => setTimeout(r, 20));
    await app.request("/api/jobs", post("", { project: "josh/fio", kind: "subagent", input: {} }));
    await app.request("/api/jobs", post("", { project: "josh/fio", kind: "shell", input: {} }));
    const res = await (await waiting).json();
    expect(res.job).toMatchObject({ kind: "shell", status: "running", worker: "mac" });
    const empty = await (
      await app.request("/api/workers/mac/claim", post("", { ...claim, wait_ms: 10 }))
    ).json();
    expect(empty.job).toBeNull();
  });

  it("answers an attention item and cancels a job", async () => {
    const { app, jobs } = build();
    const j = jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
    const cancelled = await (
      await app.request(`/api/jobs/${j.id}/cancel`, { method: "POST" })
    ).json();
    expect(cancelled.status).toBe("cancelled");
    const k = jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
    jobs.claim("mac", { ...claim, place: "local", cpus: 0, free_mb: 0, wait_ms: 0 });
    jobs.finish(k.id, {
      result: {
        done: "",
        next: "",
        blockers: "",
        decisions: "",
        snippet: "",
        attention: [
          {
            id: "a1",
            kind: "approval",
            text: "merge?",
            options: [],
            recommended: null,
            answer: null,
          },
        ],
        artifacts: { commits: [], prs: [], files: [] },
      },
    });
    const answered = await (
      await app.request(`/api/jobs/${k.id}/answer`, post("", { item: "a1", answer: "yes" }))
    ).json();
    expect(answered.result.attention[0].answer).toBe("yes");
  });

  it("lists unanswered attention and proposed writes past the history limits", async () => {
    const { app, jobs, actions } = build();
    const first = jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: {} }, 1000);
    jobs.claim("mac", { ...claim, place: "local", cpus: 0, free_mb: 0, wait_ms: 0 });
    jobs.finish(first.id, {
      result: {
        done: "",
        next: "",
        blockers: "",
        decisions: "",
        snippet: "",
        attention: [
          {
            id: "q1",
            kind: "question",
            text: "Which?",
            options: [],
            recommended: null,
            answer: null,
          },
        ],
        artifacts: { commits: [], prs: [], files: [] },
      },
    });
    for (let i = 0; i < 35; i++) {
      const j = jobs.enqueue({ project: "p", kind: "shell", input: {}, needs: {} });
      jobs.claim("mac", { ...claim, place: "local", cpus: 0, free_mb: 0, wait_ms: 0 });
      jobs.finish(j.id, { error: "x" });
    }
    const view = await (await app.request("/api/jobs?limit=30")).json();
    expect(view.jobs.some((j: { id: string }) => j.id === first.id)).toBe(false);
    expect(view.open_attention.map((j: { id: string }) => j.id)).toEqual([first.id]);
    const pending = actions.propose(
      "comment_on_issue",
      { repo: "p/p", number: 1, body: "b" },
      "Comment",
      1000,
    );
    for (let i = 0; i < 55; i++) {
      actions.dismiss(
        actions.propose("comment_on_issue", { repo: "p/p", number: 1, body: "b" }, "c").id,
      );
    }
    const list = await (await app.request("/api/actions")).json();
    expect(list.actions.some((a: { id: string }) => a.id === pending.id)).toBe(false);
    expect(list.open.map((a: { id: string }) => a.id)).toEqual([pending.id]);
  });
});

describe("confirmed writes", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("confirms a card from the chat with the tool result as the record", async () => {
    const store = new Store(":memory:");
    const card = new ActionStore(store.db).propose(
      "file_issue",
      { repo: "josh/fio", title: "fix: thing" },
      "File issue on josh/fio: fix: thing",
    );
    const provider = new FakeProvider([
      [call("c1", "confirm_action", { id: card.id.slice(0, 8) }), done("tool_calls")],
      [text("Filed it."), done()],
    ]);
    const { app, github } = build({ provider, store });
    await sse(await app.request("/api/chat", post({ text: "yes, file it" })));
    expect(github.posts.map((p) => p.path)).toEqual(["/repos/josh/fio/issues"]);
    const parts = store.list().map((m) => m.parts[0]);
    // The call is followed directly by its result: no note lands between them.
    const at = parts.findIndex((p) => p?.type === "tool_call");
    expect(parts[at + 1]).toMatchObject({ type: "tool_result", name: "confirm_action" });
    expect(parts[at + 1]?.type === "tool_result" && parts[at + 1]).toMatchObject({
      is_error: false,
    });
    expect(JSON.stringify(parts[at + 1])).toContain(
      "Filed https://github.com/josh/fio/issues/99: fix: thing",
    );
    expect(parts.at(-1)).toMatchObject({ type: "text", text: "Filed it." });
  });

  it("proposes an issue from the chat, files it only on confirm, and notes it in the conversation", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "propose_issue", {
          repo: "josh/fio",
          title: "fix: thing",
          body: "why",
          labels: ["p2"],
        }),
        done("tool_calls"),
      ],
      [text("Proposed it."), done()],
    ]);
    const { app, store, github, actions } = build({ provider });
    const events = await sse(
      await app.request("/api/chat", post({ text: "file an issue for the thing" })),
    );
    const proposal = events.find((e) => e.event === "proposal")?.data as {
      id: string;
      summary: string;
    };
    expect(proposal.summary).toBe("File issue on josh/fio: fix: thing");
    expect(github.posts).toEqual([]);
    expect(actions.list("proposed")).toHaveLength(1);

    const confirmed = await (
      await app.request(`/api/actions/${proposal.id}/confirm`, { method: "POST" })
    ).json();
    expect(confirmed).toMatchObject({ status: "done", result: { number: 99 } });
    expect(github.posts).toEqual([
      {
        path: "/repos/josh/fio/issues",
        body: { title: "fix: thing", body: "why", labels: ["p2"] },
      },
    ]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Filed https://github.com/josh/fio/issues/99: fix: thing",
    });
    // A second confirm does nothing.
    expect(
      (await (await app.request(`/api/actions/${proposal.id}/confirm`, { method: "POST" })).json())
        .status,
    ).toBe("done");
    expect(github.posts).toHaveLength(1);
  });

  it("dismisses a proposal", async () => {
    const { app, actions, github } = build();
    const a = actions.propose(
      "file_issue",
      { repo: "josh/fio", title: "feat: x" },
      "File issue on josh/fio: feat: x",
    );
    expect(
      (await (await app.request(`/api/actions/${a.id}/dismiss`, { method: "POST" })).json()).status,
    ).toBe("dismissed");
    expect(
      (await (await app.request(`/api/actions/${a.id}/confirm`, { method: "POST" })).json()).status,
    ).toBe("dismissed");
    expect(github.posts).toEqual([]);
  });

  it("dismisses a failed write, or proposes it again to confirm once more", async () => {
    const { app, actions } = build();
    const fail = async () => {
      const a = actions.propose(
        "file_issue",
        { repo: "josh/fio", title: "feat: x" },
        "File issue on josh/fio: feat: x",
      );
      await actions.confirm(a.id, async () => {
        throw new Error("GitHub 502 for POST /repos/josh/fio/issues: {}");
      });
      return a;
    };
    const first = await fail();
    expect(
      (await (await app.request(`/api/actions/${first.id}/dismiss`, { method: "POST" })).json())
        .status,
    ).toBe("dismissed");
    const second = await fail();
    const again = await (
      await app.request(`/api/actions/${second.id}/retry`, { method: "POST" })
    ).json();
    expect(again.status).toBe("proposed");
    expect(again.id).not.toBe(second.id);
    expect(again.input).toEqual(second.input);
    expect(actions.get(second.id)?.status).toBe("dismissed");
  });
});

describe("GitHub writes behind confirmation", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const confirm = async (app: ReturnType<typeof build>["app"], id: string) =>
    (await app.request(`/api/actions/${id}/confirm`, { method: "POST" })).json();
  const openPull = {
    title: "feat: thing 7",
    state: "open",
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { sha: "head7", ref: "feat/thing-7", repo: { full_name: "josh/fio" } },
  };
  const gh = () =>
    new FakeGitHub([repo("fio")], {
      "/repos/josh/fio/pulls/7": openPull,
      "/repos/josh/fio/pulls/8": { ...openPull, state: "closed", merged: true },
      "/repos/josh/fio": { default_branch: "main" },
    });

  it("every write tool records a proposal and writes nothing on its own", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "propose_issue", { repo: "josh/fio", title: "fix: a" }),
        call("c2", "comment_on_issue", { repo: "josh/fio", number: 4, body: "on it" }),
        call("c3", "set_labels", { repo: "josh/fio", number: 4, add: ["p1"] }),
        call("c4", "close_issue", { repo: "josh/fio", number: 5 }),
        call("c5", "create_pull_request", {
          repo: "josh/fio",
          title: "feat: b",
          head: "feat/b",
        }),
        call("c6", "merge_pull_request", { repo: "josh/fio", number: 7 }),
        done("tool_calls"),
      ],
      [text("Six cards."), done()],
    ]);
    const github = gh();
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "do all of it" })));
    expect(
      events.filter((e) => e.event === "proposal").map((e) => (e.data as { kind: string }).kind),
    ).toEqual([
      "file_issue",
      "comment_on_issue",
      "set_labels",
      "close_issue",
      "create_pull_request",
      "merge_pull_request",
    ]);
    expect(actions.list("proposed")).toHaveLength(6);
    expect(github.posts).toEqual([]);
    expect(github.requests).toEqual([]);
    // The PR card carries the resolved base and the draft state.
    expect(actions.list().find((a) => a.kind === "create_pull_request")).toMatchObject({
      input: { base: "main", draft: true },
      summary: "Open draft PR on josh/fio, feat/b into main: feat: b",
    });
    // The merge pins the head it was proposed against.
    expect(actions.list().find((a) => a.kind === "merge_pull_request")?.input).toMatchObject({
      sha: "head7",
      branch: "feat/thing-7",
      method: "squash",
    });
  });

  it("labels an issue only on confirm and notes the result in the conversation", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "set_labels", {
          repo: "josh/fio",
          number: 4,
          add: ["p1", "area/github"],
          remove: ["p3"],
        }),
        done("tool_calls"),
      ],
      [text("Proposed."), done()],
    ]);
    const github = gh();
    const { app, store } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "make #4 p1" })));
    const p = events.find((e) => e.event === "proposal")?.data as { id: string; summary: string };
    expect(p.summary).toBe("Labels on josh/fio#4: +p1 +area/github -p3");
    expect(github.posts).toEqual([]);

    expect(await confirm(app, p.id)).toMatchObject({ status: "done" });
    expect(github.posts).toEqual([
      { path: "/repos/josh/fio/issues/4/labels", body: { labels: ["p1", "area/github"] } },
    ]);
    expect(github.requests).toEqual([
      { method: "DELETE", path: "/repos/josh/fio/issues/4/labels/p3", body: undefined },
    ]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Labels on josh/fio#4: +p1 +area/github -p3: done (https://github.com/josh/fio/issues/4)",
    });
  });

  it("runs each confirmed kind against the right endpoint", async () => {
    const github = gh();
    const { app, actions } = build({ github });
    const ids = [
      actions.propose("comment_on_issue", { repo: "josh/fio", number: 4, body: "hi" }, "c"),
      actions.propose(
        "close_issue",
        { repo: "josh/fio", number: 5, reason: "not_planned", comment: "dup" },
        "x",
      ),
      actions.propose(
        "create_pull_request",
        { repo: "josh/fio", title: "feat: b", head: "feat/b", body: "Closes josh/fio#4" },
        "o",
      ),
      actions.propose(
        "merge_pull_request",
        { repo: "josh/fio", number: 7, sha: "head7", branch: "feat/thing-7" },
        "m",
      ),
    ].map((a) => a.id);
    const results = [];
    for (const id of ids) results.push(await confirm(app, id));
    expect(results.map((r) => r.status)).toEqual(["done", "done", "done", "done"]);
    expect(github.posts).toEqual([
      { path: "/repos/josh/fio/issues/4/comments", body: { body: "hi" } },
      { path: "/repos/josh/fio/issues/5/comments", body: { body: "dup" } },
      {
        path: "/repos/josh/fio/pulls",
        body: {
          title: "feat: b",
          body: "Closes josh/fio#4",
          head: "feat/b",
          base: "main",
          draft: true,
        },
      },
    ]);
    expect(github.requests).toEqual([
      {
        method: "PATCH",
        path: "/repos/josh/fio/issues/5",
        body: { state: "closed", state_reason: "not_planned" },
      },
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "squash", sha: "head7" },
      },
      { method: "DELETE", path: "/repos/josh/fio/git/refs/heads/feat/thing-7", body: undefined },
    ]);
    expect(results[3]).toMatchObject({ result: { merged: true, sha: "mergesha" } });
  });

  it("runs a write once when confirmed twice at the same time", async () => {
    const github = gh();
    const { app, actions, store } = build({ github });
    const a = actions.propose("comment_on_issue", { repo: "josh/fio", number: 4, body: "x" }, "c");
    const before = store.list().length;
    await Promise.all([confirm(app, a.id), confirm(app, a.id)]);
    expect(github.posts).toHaveLength(1);
    expect(actions.get(a.id)?.status).toBe("done");
    expect(store.list().length).toBe(before + 1);
  });

  it("uses an allowed method after confirming a mergeable pull request", async () => {
    const github = gh();
    github.setRest("/repos/josh/fio", {
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
    });
    const { app, actions } = build({ github });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "josh/fio", number: 7, sha: "head7", method: "squash" },
      "Merge josh/fio#7",
    );
    expect(await confirm(app, a.id)).toMatchObject({
      status: "done",
      result: { merged: true, method: "rebase" },
    });
    expect(github.requests).toEqual([
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "rebase", sha: "head7" },
      },
    ]);
  });

  it("records a failed write and says so in the conversation", async () => {
    const github = gh();
    github.request = async () => {
      throw new Error(
        'GitHub 405 for PUT /repos/josh/fio/pulls/7/merge: {"message":"Pull Request is not mergeable"}',
      );
    };
    const { app, actions, store } = build({ github });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "josh/fio", number: 7, sha: "head7" },
      "Merge josh/fio#7",
    );
    expect(await confirm(app, a.id)).toMatchObject({
      status: "failed",
      error: "not merged: 405 Pull Request is not mergeable",
    });
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Merge josh/fio#7: failed (not merged: 405 Pull Request is not mergeable)",
    });
  });

  it("never calls merge on a conflicting, uncomputed, or moved pull request", async () => {
    const cases = [
      [
        { mergeable: false, mergeable_state: "dirty" },
        "head7",
        "merge conflicts; resolve them first",
      ],
      [
        { mergeable: null, mergeable_state: "unknown" },
        "head7",
        "GitHub has not computed mergeability yet; try again shortly",
      ],
      [{}, "old", "head moved from old to head7 since the proposal; propose the merge again"],
    ] as const;
    for (const [state, sha, error] of cases) {
      const github = new FakeGitHub([repo("fio")], {
        "/repos/josh/fio/pulls/7": { ...openPull, ...state },
      });
      const { app, actions } = build({ github });
      const a = actions.propose("merge_pull_request", { repo: "josh/fio", number: 7, sha }, "m");
      expect(await confirm(app, a.id)).toMatchObject({
        status: "failed",
        error: `not merged: ${error}`,
      });
      expect(github.requests).toEqual([]);
    }
  });

  it("does not propose merging a pull request GitHub reports as conflicting", async () => {
    const provider = new FakeProvider([
      [call("c1", "merge_pull_request", { repo: "josh/fio", number: 7 }), done("tool_calls")],
      [text("It conflicts."), done()],
    ]);
    const github = new FakeGitHub([repo("fio")], {
      "/repos/josh/fio/pulls/7": { ...openPull, mergeable: false, mergeable_state: "dirty" },
    });
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "merge #7" })));
    expect(events.find((e) => e.event === "tool_result")?.data).toMatchObject({ is_error: true });
    expect(actions.list()).toEqual([]);
  });

  it("does not propose merging a pull request that is already merged", async () => {
    const provider = new FakeProvider([
      [call("c1", "merge_pull_request", { repo: "josh/fio", number: 8 }), done("tool_calls")],
      [text("It is merged."), done()],
    ]);
    const github = gh();
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "merge #8" })));
    expect(events.find((e) => e.event === "tool_result")?.data).toMatchObject({ is_error: true });
    expect(actions.list()).toEqual([]);
  });

  it("rejects a label proposal with nothing to change", async () => {
    const { actions } = build();
    expect(() => actions.propose("set_labels", { repo: "josh/fio", number: 4 }, "l")).toThrow();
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

describe("research in the app", () => {
  it("writes research documents from write_note and serves them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-research-app-"));
    const provider = new FakeProvider([
      [
        call("r1", "write_note", {
          kind: "research",
          title: "OTP on Sprites",
          name: "otp-sprites",
          text: "## Answer\n\nYes. See josh/fio#72.",
        }),
        done("tool_calls"),
      ],
      [text("Written."), done()],
      [
        call("r2", "write_note", {
          kind: "research",
          title: "OTP on Sprites at five nodes",
          name: "otp-sprites",
          text: "## Answer\n\nFive times the cost.",
        }),
        done("tool_calls"),
      ],
      [text("Revised."), done()],
    ]);
    const { app, store, records } = build({ provider, outputsDir: join(dir, "outputs") });
    const post = (t: string) => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t }),
    });
    try {
      await sse(await app.request("/api/chat", post("look into OTP on Sprites")));
      await sse(await app.request("/api/chat", post("what about five nodes?")));
      expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          "get_research",
          "list_research",
          "set_research_status",
          "link_research",
          "search_by_tags",
          "list_tags",
          "health",
        ]),
      );
      expect(records.list({ kind: "research" })).toHaveLength(1);
      const tagged = await (await app.request("/api/tags?tags=kind:research")).json();
      expect(tagged.items).toHaveLength(1);
      expect(tagged.items[0]).toMatchObject({
        key: `record:${records.list({ kind: "research" })[0]?.id}`,
        text: "## Answer\n\nFive times the cost.",
      });
      const list = await (await app.request("/api/research?status=answered")).json();
      expect(list.research).toHaveLength(1);
      expect(list.research[0]).toMatchObject({
        name: "otp-sprites",
        question: "OTP on Sprites",
        status: "answered",
        links: ["josh/fio#72"],
        revisions: 2,
      });
      expect((await (await app.request("/api/research?status=open")).json()).research).toEqual([]);
      expect((await (await app.request("/api/research?q=five")).json()).research).toHaveLength(1);
      const one = await (await app.request("/api/research/otp-sprites")).json();
      expect(one.revisions.map((v: { n: number; prompt: string }) => [v.n, v.prompt])).toEqual([
        [1, "OTP on Sprites"],
        [2, "OTP on Sprites at five nodes"],
      ]);
      expect((await app.request("/api/research/missing")).status).toBe(404);
      const outputs = (await (await app.request("/api/outputs")).json()).outputs.map(
        (f: { path: string }) => f.path,
      );
      expect(outputs.sort()).toEqual([
        "research/otp-sprites.md",
        "research/otp-sprites/1.md",
        "research/otp-sprites/2.md",
      ]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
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

describe("changes endpoints", () => {
  const pr = (state = "OPEN", checks = "FAILURE") => ({
    __typename: "PullRequest",
    title: "feat: tracked change",
    url: "https://github.com/josh/fio/pull/5",
    state,
    isDraft: false,
    updatedAt: "2026-10-23T10:00:00Z",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] },
  });

  it("tracks a PR mentioned in chat, serves cached state, and refreshes it after merging", async () => {
    const { app, github } = build();
    const graphql = vi.spyOn(github, "graphql").mockResolvedValue({ r0: { item: pr() } });
    await sse(
      await app.request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Check josh/fio#5" }),
      }),
    );
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toMatchObject([
      {
        repo: "josh/fio",
        number: 5,
        title: "feat: tracked change",
        state: "open",
        checks: "failure",
        url: "https://github.com/josh/fio/pull/5",
        created_by: "human",
      },
    ]);
    await app.request("/api/changes");
    expect(graphql).toHaveBeenCalledTimes(1);
    graphql.mockResolvedValue({ r0: { item: pr("MERGED", "SUCCESS") } });
    const refreshed = await (await app.request("/api/changes?refresh=1")).json();
    expect(refreshed.changes[0]).toMatchObject({ state: "merged", checks: "success" });
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("backfills old messages and captures assistant references without a successful turn", async () => {
    const store = new Store(":memory:");
    store.add("user", [{ type: "text", text: "Earlier: https://github.com/josh/fio/pull/5" }]);
    const { app, github } = build({ store });
    vi.spyOn(github, "graphql").mockResolvedValue({
      r0: { item: pr() },
      r1: { item: { ...pr(), url: "https://github.com/josh/fio/pull/6" } },
    });
    store.add("assistant", [{ type: "text", text: "Also josh/fio#6" }]);
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes.map((c: { number: number }) => c.number)).toEqual([5, 6]);
  });

  it("skips malformed stored reports without blocking startup or valid backfill", async () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    for (const result of [
      "not JSON",
      '{"artifacts":null}',
      JSON.stringify(JobResult.parse({ done: "josh/fio#5" })),
    ]) {
      const job = jobs.enqueue({ kind: "shell", project: "josh/fio", input: {}, needs: {} });
      store.db.prepare("UPDATE jobs SET result = ? WHERE id = ?").run(result, job.id);
    }
    const { app, github } = build({ store });
    vi.spyOn(github, "graphql").mockResolvedValue({ r0: { item: pr() } });
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0].number).toBe(5);
  });

  it("tracks PRs and commits from a finished worker report and backfills reports on restart", async () => {
    const { app, jobs, github, store } = build();
    const job = jobs.enqueue({ kind: "shell", project: "josh/fio", input: {}, needs: {} });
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
    jobs.finish(job.id, {
      result: JobResult.parse({
        done: "Opened https://github.com/josh/fio/pull/5",
        artifacts: { commits: ["abcdef1234567890"], prs: ["5"] },
      }),
    });
    vi.spyOn(github, "graphql").mockResolvedValue({});
    const view = await (await app.request("/api/changes")).json();
    expect(view.changes).toHaveLength(2);
    expect(view.changes.every((c: { created_by: string }) => c.created_by === "fio")).toBe(true);
    expect(view.changes.some((c: { kind: string }) => c.kind === "commit")).toBe(true);
    // Rebuild the index from older reports, as on the first start after upgrading.
    store.db.exec("DELETE FROM changes");
    const restarted = build({ store });
    vi.spyOn(restarted.github, "graphql").mockResolvedValue({});
    expect((await (await restarted.app.request("/api/changes")).json()).changes).toHaveLength(2);
  });
});

describe("the repo list from the chat", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("adds and removes a repo only on confirm, and the dashboard reads the new list", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "add_repo", { repo: "josh/Fresh" }),
        call("c2", "remove_repo", { repo: "Josh/Parole" }),
        done("tool_calls"),
      ],
      [text("Two cards."), done()],
    ]);
    const github = new FakeGitHub([repo("fio")], {
      "/repos/josh/Fresh": { full_name: "josh/fresh" },
    });
    const { app, actions, repos, store } = build({ provider, github });
    const events = await sse(
      await app.request("/api/chat", post({ text: "swap parole for fresh" })),
    );
    const cards = events
      .filter((e) => e.event === "proposal")
      .map((e) => e.data as { id: string; kind: string; summary: string });
    expect(cards.map((c) => c.summary)).toEqual([
      "Add josh/fresh to the repos fio manages",
      "Remove josh/parole from the repos fio manages",
    ]);
    expect(repos.list()).toEqual(["josh/fio", "josh/parole"]);
    expect(actions.list("proposed")).toHaveLength(2);

    for (const c of cards) {
      const a = await (
        await app.request(`/api/actions/${c.id}/confirm`, { method: "POST" })
      ).json();
      expect(a.status).toBe("done");
    }
    expect(repos.list()).toEqual(["josh/fio", "josh/fresh"]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Removed josh/parole from the repos fio manages",
    });
    expect((await (await app.request("/api/status")).json()).repos).toEqual([
      "josh/fio",
      "josh/fresh",
    ]);
    await app.request("/api/repos?refresh=1");
    expect(github.calls.filter((c) => c.startsWith("dashboard")).at(-1)).toBe(
      "dashboard josh/fio,josh/fresh",
    );
    // Nothing went to GitHub but the read that checked the repo exists.
    expect(github.posts).toEqual([]);
    expect(github.requests).toEqual([]);
  });

  it("does not propose a repo that is missing, already listed, or not listed", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "add_repo", { repo: "josh/ghost" }),
        call("c2", "add_repo", { repo: "josh/fio" }),
        call("c3", "remove_repo", { repo: "josh/other" }),
        done("tool_calls"),
      ],
      [text("None of those."), done()],
    ]);
    const github = new FakeGitHub([], { "/repos/josh/fio": { full_name: "josh/fio" } });
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "try" })));
    expect(events.filter((e) => e.event === "proposal")).toEqual([]);
    expect(actions.list()).toEqual([]);
    const errors = events
      .filter((e) => e.event === "tool_result")
      .map((e) => JSON.stringify(e.data));
    expect(errors.some((e) => e.includes("404"))).toBe(true);
    expect(errors.some((e) => e.includes("already in the list"))).toBe(true);
    expect(errors.some((e) => e.includes("not in the list"))).toBe(true);
  });

  it("a confirm that finds the list already changed fails and says so", async () => {
    const { app, actions, repos } = build();
    const a = actions.propose("remove_repo", { repo: "josh/parole" }, "r");
    repos.remove("josh/parole");
    const res = await (
      await app.request(`/api/actions/${a.id}/confirm`, { method: "POST" })
    ).json();
    expect(res).toMatchObject({ status: "failed", error: "josh/parole is not in the list" });
  });
});

describe("DashboardCache", () => {
  it("does not let a fetch for an old repo list serve or replace the current one", async () => {
    const list = ["josh/fio", "josh/parole"];
    const releases: (() => void)[] = [];
    const github = new FakeGitHub([repo("fio")]);
    github.dashboard = async (names: string[]) => {
      github.calls.push(`dashboard ${names.join(",")}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      return names.map((n) => repo(n.split("/")[1] ?? n));
    };
    const cache = new DashboardCache(github, () => list);
    const first = cache.get(true);
    list.splice(1, 1);
    const second = cache.get(true);
    expect(github.calls).toEqual(["dashboard josh/fio,josh/parole", "dashboard josh/fio"]);
    // The newer fetch finishes first, then the stale one.
    releases[1]?.();
    await second;
    releases[0]?.();
    await first;
    const d = await cache.get();
    expect(d.repos.map((r) => r.name)).toEqual(["fio"]);
    expect(github.calls).toHaveLength(2);
  });
});

describe("GET /api/ref", () => {
  it("answers a merged PR's title and state, and caches it", async () => {
    const github = new FakeGitHub([], {
      "/repos/josh/adrs/issues/396": {
        title: "fix: run ADR014 with the detected format",
        state: "closed",
        html_url: "https://github.com/josh/adrs/pull/396",
        pull_request: { merged_at: "2026-10-24T20:00:00Z" },
      },
    });
    const { app } = build({ github });
    const get = async () => (await app.request("/api/ref?repo=josh/adrs&number=396")).json();
    expect(await get()).toEqual({
      repo: "josh/adrs",
      number: 396,
      title: "fix: run ADR014 with the detected format",
      kind: "pr",
      state: "merged",
      url: "https://github.com/josh/adrs/pull/396",
    });
    await get();
    expect(github.calls.filter((c) => c.includes("issues/396"))).toHaveLength(1);
  });

  it("refuses a malformed repo and answers 404 for an unknown number", async () => {
    const { app } = build();
    expect((await app.request("/api/ref?repo=nope&number=1")).status).toBe(400);
    expect((await app.request("/api/ref?repo=josh/fio&number=1")).status).toBe(404);
  });
});

it("validates dependency batch confirmation and returns dependency metadata", async () => {
  const github = new FakeGitHub([
    repo("fio", {
      private: false,
      pulls: [pull(7, { author: "dependabot[bot]", title: "bump hono from 4.1.0 to 4.2.0" })],
    }),
  ]);
  const { app } = build({ github });
  const plan = await app.request("/api/watch", { method: "POST" });
  const view = await plan.json();
  const id = view.work[0]?.id;
  expect(view.work[0]?.dependency).toMatchObject({ bot: "dependabot", major: false });
  const confirm = await app.request("/api/work/dependencies/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [id] }),
  });
  expect(confirm.status).toBe(200);
  expect((await confirm.json()).work[0]?.id).toBe(id);
  for (const body of [{ ids: [] }, { ids: ["missing"] }, { repo: "josh/fio" }]) {
    const res = await app.request("/api/work/dependencies/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  }
});
