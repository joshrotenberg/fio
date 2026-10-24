import { describe, expect, it, vi } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { call, done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

function build(
  o: { token?: string; provider?: FakeProvider; github?: FakeGitHub; store?: Store } = {},
) {
  const store = o.store ?? new Store(":memory:");
  const github = o.github ?? new FakeGitHub([repo("fio"), repo("parole")]);
  const capo = o.provider ?? new FakeProvider([[text("hello"), done()]]);
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const actions = new ActionStore(store.db);
  const records = new RecordStore(store.db);
  const app = createApp(store, {
    token: o.token ?? "",
    jobs,
    watch,
    actions,
    records,
    summarizeEvery: 0,
    capo,
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, ["josh/fio", "josh/parole"]),
    repos: ["josh/fio", "josh/parole"],
  });
  return { app, store, github, capo, jobs, actions, records };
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

describe("confirmed writes", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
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

  it("records a failed write and says so in the conversation", async () => {
    const github = gh();
    github.request = async () => {
      throw new Error("GitHub 409 for PUT: head moved");
    };
    const { app, actions, store } = build({ github });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "josh/fio", number: 7, sha: "old" },
      "Merge josh/fio#7",
    );
    expect(await confirm(app, a.id)).toMatchObject({
      status: "failed",
      error: "GitHub 409 for PUT: head moved",
    });
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Merge josh/fio#7: failed (GitHub 409 for PUT: head moved)",
    });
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
    await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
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
