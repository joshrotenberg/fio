import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { Watch } from "../src/server/watch.ts";
import { call, done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

function build(o: { token?: string; provider?: FakeProvider; github?: FakeGitHub } = {}) {
  const store = new Store(":memory:");
  const github = o.github ?? new FakeGitHub([repo("fio"), repo("parole")]);
  const capo = o.provider ?? new FakeProvider([[text("hello"), done()]]);
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const app = createApp(store, {
    token: o.token ?? "",
    jobs,
    watch,
    capo,
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, ["josh/fio", "josh/parole"]),
    repos: ["josh/fio", "josh/parole"],
  });
  return { app, store, github, capo, jobs };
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
  it("requires the token when one is set, by query, cookie, or bearer", async () => {
    const { app } = build({ token: "secret" });
    expect((await app.request("/api/status")).status).toBe(401);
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
        attention: [{ id: "a1", kind: "approval", text: "merge?", options: [], answer: null }],
        artifacts: { commits: [], prs: [], files: [] },
      },
    });
    const answered = await (
      await app.request(`/api/jobs/${k.id}/answer`, post("", { item: "a1", answer: "yes" }))
    ).json();
    expect(answered.result.attention[0].answer).toBe("yes");
  });
});
