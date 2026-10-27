import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { RepoSettingsStore } from "../src/server/settings.ts";
import { Watch } from "../src/server/watch.ts";
import type { Dashboard } from "../src/shared/schema.ts";
import { defaultSettings, resolveSettings } from "../src/shared/settings.ts";
import { call, done, FakeGitHub, FakeProvider, pull, repo, text } from "./fakes.ts";

const dash = (repos: Dashboard["repos"]): Dashboard => ({ repos, fetched_at: 1, error: null });
const issue = (n: number, labels: string[] = []) => ({
  number: n,
  title: `feat: thing ${n}`,
  url: `u${n}`,
  author: "josh",
  labels,
  linked_prs: [],
  updated_at: "",
});
const approve = (db: DatabaseSync, repoName: string, n: number, sha: string) =>
  db
    .prepare(
      "INSERT INTO reviews (repo, number, sha, harness, verdict, job_id, at) VALUES (?, ?, ?, 'codex', 'approve', 'j', 1)",
    )
    .run(repoName, n, sha);
const livePull = (sha: string) => ({
  state: "open",
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  head: { sha },
});

describe("RepoSettingsStore", () => {
  it("stores overrides only, logs who changed what, and keeps a record", () => {
    const db = new DatabaseSync(":memory:");
    const records = new RecordStore(db);
    const s = new RepoSettingsStore(db, { records });
    expect(s.resolved("josh/snodo", false)).toEqual(defaultSettings(false));

    expect(s.set("josh/snodo", "implement", "act", { private: false, by: "page" }, 10)).toEqual({
      repo: "josh/snodo",
      key: "implement",
      from: "ask",
      to: "act",
      by: "page",
      at: 10,
    });
    // Equal to the default: stored as no override, and nothing changed so nothing is logged.
    expect(s.set("josh/snodo", "merge", "ask", { private: false, by: "page" }, 11)).toBeUndefined();
    expect(s.overrides("josh/snodo")).toEqual({ implement: "act" });
    expect(s.overrides("JOSH/SNODO")).toEqual({ implement: "act" });
    expect(() =>
      s.set("josh/snodo", "merge", "sometimes" as never, { private: false, by: "page" }),
    ).toThrow();

    s.set("josh/snodo", "large_diff", 1500, { private: false, by: "chat" }, 12);
    expect(s.reset("josh/snodo", "page", 13)).toMatchObject({
      key: "reset",
      from: "implement, large_diff",
    });
    expect(s.overrides("josh/snodo")).toEqual({});
    expect(s.reset("josh/snodo", "page", 14)).toBeUndefined();
    expect(s.changes().map((c) => [c.key, c.by])).toEqual([
      ["reset", "page"],
      ["large_diff", "chat"],
      ["implement", "page"],
    ]);
    expect(records.search("settings snodo").map((r) => r.title)).toContain(
      "Settings: josh/snodo implement issues: ask to act",
    );
  });

  it("ignores a stored value that no longer parses, key by key", () => {
    expect(resolveSettings({ merge: "never" as never, fix: "ask" }, true)).toMatchObject({
      merge: "auto",
      fix: "ask",
    });
  });
});

describe("settings in the watch loop", () => {
  const setup = () => {
    const db = new DatabaseSync(":memory:");
    const jobs = new JobStore(db);
    const github = new FakeGitHub([]);
    const actions = new ActionStore(db);
    const settings = new RepoSettingsStore(db);
    const w = new Watch(db, jobs, "josh", { github, actions, settings });
    return { db, jobs, github, actions, settings, w };
  };

  it("re-decides a proposal on the tick after a setting turns it into an act", async () => {
    const { jobs, settings, w } = setup();
    const state = dash([repo("snodo", { private: false, issues: [issue(5)] })]);
    const [p] = await w.tick(state, 1000);
    expect(p).toMatchObject({ action: "implement_issue", status: "proposed", rule: "public-repo" });

    settings.set("josh/snodo", "implement", "act", { private: false, by: "page" });
    const touched = await w.tick(state, 2000);
    expect(touched.map((x) => [x.id === p?.id, x.status])).toEqual([
      [true, "stale"],
      [false, "queued"],
    ]);
    expect(touched[0]?.error).toMatch(/^re-decided: act/);
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual(["implement_issue"]);

    // Off: the next issue is noted as skipped, not proposed.
    settings.set("josh/snodo", "implement", "off", { private: false, by: "page" });
    const [skip] = await w.tick(
      dash([repo("snodo", { private: false, issues: [issue(5), issue(6)] })]),
      3000,
    );
    expect(skip).toMatchObject({ number: 6, status: "skipped", rule: "setting-off" });
  });

  it("retires a pending proposal when its setting is switched off", async () => {
    const { jobs, settings, w } = setup();
    const state = dash([repo("snodo", { private: false, issues: [issue(5)] })]);
    const [p] = await w.tick(state, 1000);
    expect(p?.status).toBe("proposed");

    settings.set("josh/snodo", "implement", "off", { private: false, by: "page" });
    const touched = await w.tick(state, 2000);
    expect(touched.map((x) => [x.id === p?.id, x.status])).toEqual([
      [true, "stale"],
      [false, "skipped"],
    ]);
    expect(touched[1]?.rule).toBe("setting-off");
    expect(w.proposals()).toEqual([]);
    expect(jobs.list({ status: "queued" })).toEqual([]);
  });

  it("merges with the repo's method and keeps the branch when deletion is off", async () => {
    const { db, github, settings, w } = setup();
    settings.set("josh/fio", "merge_method", "rebase", { private: true, by: "page" });
    settings.set("josh/fio", "delete_branch", "off", { private: true, by: "page" });
    approve(db, "josh/fio", 7, "sha7");
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    const [m] = await w.tick(dash([repo("fio", { pulls: [pull(7)] })]), 1000);
    expect(m).toMatchObject({ action: "merge_pr", status: "done" });
    expect(github.requests).toEqual([
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "rebase", sha: "sha7" },
      },
    ]);
  });

  it("turns on GitHub auto-merge when the repo allows it and requires checks", async () => {
    const { db, github, actions, w } = setup();
    approve(db, "josh/fio", 7, "sha7");
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    github.setRest("/repos/josh/fio", { allow_auto_merge: true });
    github.setRest("/repos/josh/fio/branches/main", {
      protection: { required_status_checks: { contexts: ["ci"] } },
    });
    const state = dash([repo("fio", { pulls: [pull(7)] })]);
    const [m] = await w.tick(state, 1000);
    expect(m).toMatchObject({ action: "merge_pr", status: "done" });
    expect(github.requests.map((r) => [r.method, r.body?.method ?? null])).toEqual([
      ["GRAPHQL", null],
      ["GRAPHQL", "SQUASH"],
    ]);
    expect(actions.list().find((a) => a.kind === "merge_pr")?.result).toMatchObject({
      auto_merge: true,
    });
    // GitHub finishes it; the next tick does not turn it on again.
    expect(await w.tick(state, 2000)).toEqual([]);
  });

  it("merges directly under auto when the repo has no required checks", async () => {
    const { db, github, w } = setup();
    approve(db, "josh/fio", 7, "sha7");
    github.setRest("/repos/josh/fio/pulls/7", livePull("sha7"));
    github.setRest("/repos/josh/fio", { allow_auto_merge: true });
    github.setRest("/repos/josh/fio/branches/main", { protection: { enabled: false } });
    github.setRest("/repos/josh/fio/rules/branches/main", []);
    await w.tick(dash([repo("fio", { pulls: [pull(7)] })]), 1000);
    expect(github.requests.map((r) => r.method)).toEqual(["PUT", "DELETE"]);
  });

  it("queues agent work on the repo's harness", async () => {
    const { jobs, settings, w } = setup();
    settings.set("josh/fio", "harness", "codex", { private: true, by: "page" });
    await w.tick(dash([repo("fio", { issues: [issue(5, ["p1", "size/small"])] })]), 1000);
    expect(jobs.list({ status: "queued" }).map((j) => j.harness)).toEqual(["codex"]);
  });
});

describe("the settings page and the chat", () => {
  const build = (provider = new FakeProvider([[text("hello"), done()]])) => {
    const store = new Store(":memory:");
    const github = new FakeGitHub([repo("fio"), repo("snodo", { private: false })], {
      "/repos/josh/snodo": { private: false },
    });
    const jobs = new JobStore(store.db);
    const records = new RecordStore(store.db);
    const settings = new RepoSettingsStore(store.db, { records });
    const watch = new Watch(store.db, jobs, "josh", { settings });
    const repos = new RepoList(store.db, ["josh/fio", "josh/snodo"]);
    const app = createApp(store, {
      token: "",
      jobs,
      watch,
      actions: new ActionStore(store.db),
      records,
      summarizeEvery: 0,
      capo: provider,
      providers: [{ id: "fake", model: "fake-1", configured: true }],
      github,
      dashboard: new DashboardCache(github, () => repos.list()),
      repos,
      settings,
    });
    return { app, store, watch, settings, jobs };
  };
  const send = (method: string, body?: unknown) => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  it("reads, changes, and resets a repo's settings, and the next tick follows them", async () => {
    const { app, watch, jobs } = build();
    const view = await (await app.request("/api/repos/josh/snodo/settings")).json();
    expect(view).toMatchObject({ repo: "josh/snodo", private: false, overrides: {} });
    expect(view.settings.merge).toBe("ask");

    const bad = await app.request(
      "/api/repos/josh/snodo/settings",
      send("PUT", { key: "merge", value: "sometimes" }),
    );
    expect(bad.status).toBe(400);
    expect((await app.request("/api/repos/josh/nope/settings")).status).toBe(404);

    for (const key of ["implement", "address", "fix"])
      await app.request("/api/repos/josh/snodo/settings", send("PUT", { key, value: "act" }));
    const after = await (await app.request("/api/repos/josh/snodo/settings")).json();
    expect(after.overrides).toEqual({ implement: "act", address: "act", fix: "act" });
    expect(after.settings.merge).toBe("ask");

    await watch.tick(dash([repo("snodo", { private: false, issues: [issue(5)] })]), 1000);
    expect(jobs.list({ status: "queued" }).map((j) => j.input.action)).toEqual(["implement_issue"]);

    const log = await (await app.request("/api/watch")).json();
    expect(log.settings_changes.map((c: { key: string; by: string }) => [c.key, c.by])).toEqual([
      ["fix", "page"],
      ["address", "page"],
      ["implement", "page"],
    ]);

    const reset = await (
      await app.request("/api/repos/josh/snodo/settings", send("DELETE"))
    ).json();
    expect(reset.overrides).toEqual({});
  });

  it("reads settings freely and changes one only on confirm from the chat", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "get_repo_settings", { repo: "josh/snodo" }),
        call("c2", "set_repo_setting", { repo: "josh/snodo", key: "fix", value: "act" }),
        call("c3", "set_repo_setting", { repo: "josh/snodo", key: "fix", value: "maybe" }),
        done("tool_calls"),
      ],
      [text("One card."), done()],
    ]);
    const { app, settings, store } = build(provider);
    const res = await app.request("/api/chat", send("POST", { text: "let snodo fix checks" }));
    const body = await res.text();
    expect(body).toContain('"name":"get_repo_settings","is_error":false');
    expect(body).toContain("invalid fix: act, ask, off");
    const card = body
      .split("\n\n")
      .filter((c) => c.includes("event: proposal"))
      .map((c) => JSON.parse(/^data: (.*)$/m.exec(c)?.[1] ?? "{}"));
    expect(card.map((c) => c.summary)).toEqual(["Set josh/snodo fix from ask to act"]);
    expect(settings.overrides("josh/snodo")).toEqual({});

    const a = await (
      await app.request(`/api/actions/${card[0].id}/confirm`, { method: "POST" })
    ).json();
    expect(a.status).toBe("done");
    expect(settings.overrides("josh/snodo")).toEqual({ fix: "act" });
    expect(settings.changes()[0]).toMatchObject({ key: "fix", by: "chat" });
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Settings: josh/snodo fix failing checks: ask to act",
    });
  });
});
