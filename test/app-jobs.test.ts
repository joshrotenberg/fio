import { describe, expect, it } from "vitest";
import { jobTools } from "../src/server/tools.ts";
import { build } from "./app-harness.ts";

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
