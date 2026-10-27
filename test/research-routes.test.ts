import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { ResearchStore } from "../src/server/research.ts";
import { Watch } from "../src/server/watch.ts";
import { FakeGitHub, FakeProvider, repo } from "./fakes.ts";

function build() {
  const store = new Store(":memory:");
  const github = new FakeGitHub([repo("fio")]);
  const jobs = new JobStore(store.db);
  const actions = new ActionStore(store.db);
  const records = new RecordStore(store.db);
  const research = new ResearchStore(store.db, records);
  const repos = new RepoList(store.db, ["josh/fio"]);
  const app = createApp(store, {
    token: "",
    jobs,
    watch: new Watch(store.db, jobs, "josh"),
    actions,
    records,
    research,
    summarizeEvery: 0,
    capo: new FakeProvider([]),
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, () => repos.list()),
    repos,
  });
  research.write({ name: "otp", question: "OTP on Sprites?", text: "## Answer\n\nYes." });
  return { app, jobs, actions, research };
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("research follow-ups from the document view", () => {
  it("queues a write-up follow-up and shows it as the document's job", async () => {
    const { app, jobs } = build();
    const res = await app.request(
      "/api/research/otp/follow-up",
      post({ follow_up: "At five nodes?" }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ kind: "subagent", status: "queued" });
    const job = jobs.get(body.job);
    expect(job?.input).toMatchObject({
      research: "otp",
      mode: "write-up",
      follow_up: "At five nodes?",
    });
    const doc = await (await app.request("/api/research/otp")).json();
    expect(doc.job).toEqual({ id: body.job, status: "queued", mode: "write-up" });
  });

  it("runs the question again when the follow-up is empty", async () => {
    const { app, jobs } = build();
    const body = await (
      await app.request("/api/research/otp/follow-up", post({ follow_up: " " }))
    ).json();
    expect(jobs.get(body.job)?.input.follow_up).toBeUndefined();
  });

  it("starts a read on a repo on an agent harness", async () => {
    const { app, jobs } = build();
    const body = await (
      await app.request(
        "/api/research/otp/follow-up",
        post({ follow_up: "What does fio do?", mode: "read", repo: "josh/fio" }),
      )
    ).json();
    expect(["claude-code", "codex"]).toContain(body.kind);
    expect(jobs.get(body.job)?.input).toMatchObject({ mode: "read", repo: "josh/fio" });
  });

  it("refuses what needs confirmation, a second job, bad input, and unknown documents", async () => {
    const { app, jobs, actions } = build();
    const proto = await app.request(
      "/api/research/otp/follow-up",
      post({ follow_up: "Try it", mode: "prototype", repo: "josh/fio" }),
    );
    expect(proto.status).toBe(409);
    expect((await proto.json()).error).toMatch(/prototype .*ask for it in the chat/);
    expect(jobs.list({ limit: 10 })).toEqual([]);
    expect(actions.list()).toEqual([]);

    const read = await app.request("/api/research/otp/follow-up", post({ mode: "read" }));
    expect(read.status).toBe(400);
    expect((await read.json()).error).toMatch(/needs a repo/);

    const budget = await app.request(
      "/api/research/otp/follow-up",
      post({ follow_up: "x", budget: { minutes: 600 }, sprites: true }),
    );
    expect(budget.status).toBe(200);
    const job = jobs.get((await budget.json()).job);
    expect(job?.input.budget).toEqual({ minutes: 30, tokens: 500_000 });

    const again = await app.request("/api/research/otp/follow-up", post({ follow_up: "y" }));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/already queued on otp/);

    expect((await app.request("/api/research/nope/follow-up", post({}))).status).toBe(404);
    expect((await (await app.request("/api/research/otp")).json()).job?.id).toBe(job?.id);
  });

  it("shows no job on a document nobody is working on", async () => {
    const { app } = build();
    expect((await (await app.request("/api/research/otp")).json()).job).toBeNull();
  });
});

describe("research list by project", () => {
  it("finds a repo's document beyond the global first page", async () => {
    const { app, research } = build();
    const t = Date.now();
    for (let i = 0; i < 50; i++)
      research.create({ name: `fio-q-${i}`, question: `Question ${i}?`, project: "josh/fio" }, t);
    research.write(
      { name: "campo-sync", question: "Sync?", project: "josh/campo", text: "## Answer\n\nYes." },
      t - 60_000,
    );
    const names = async (url: string) =>
      ((await (await app.request(url)).json()).research as { name: string }[]).map((d) => d.name);
    expect(await names("/api/research?limit=50")).not.toContain("campo-sync");
    expect(await names("/api/research?limit=50&project=josh%2Fcampo")).toEqual(["campo-sync"]);
  });
});
