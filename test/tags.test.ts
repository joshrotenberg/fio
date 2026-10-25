import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { TopicTagger } from "../src/server/agents/tag.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { TagStore } from "../src/server/tags.ts";
import { tagTools } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { done, FakeGitHub, FakeProvider, pull, repo, text } from "./fakes.ts";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(path = ":memory:") {
  const store = new Store(path);
  stores.push(store);
  const jobs = new JobStore(store.db);
  const records = new RecordStore(store.db);
  const actions = new ActionStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  return { store, jobs, records, actions, watch };
}
const topic = (name: string, aliases: string[] = []) => ({
  name,
  aliases,
  description: `${name} topic`,
});

describe("tag index", () => {
  it("backfills once, captures every source, survives restart, and ignores heartbeats", () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-tags-"));
    dirs.push(dir);
    const path = join(dir, "fio.db");
    const { store, records, jobs, actions } = setup(path);
    const note = records.add({
      kind: "research",
      title: "placement",
      text: "old content",
      project: "josh/fio",
      tags: ["Sprites"],
    });
    const job = jobs.record(
      {
        kind: "codex",
        project: "josh/fio",
        harness: "codex",
        needs: {},
        input: { profile: { tier: "cheap", effort: "low" } },
      },
      { id: "mac", place: "local" },
      {
        result: JobResult.parse({ done: "built", artifacts: { files: ["src/server/tags.ts"] } }),
      },
    );
    const tags = new TagStore(store.db);
    expect(records.get(note.id)?.tags).toEqual(["kind:research", "repo:josh/fio", "sprites"]);
    expect(jobs.get(job.id)?.tags).toEqual(
      expect.arrayContaining([
        "kind:job",
        "kind:codex",
        "harness:codex",
        "tier:cheap",
        "file:src/server/tags.ts",
        "dir:src",
        "dir:src/server",
      ]),
    );
    store.add("user", [{ type: "text", text: "question" }]);
    const action = actions.propose("close_issue", { repo: "josh/fio", number: 7 }, "close it");
    store.db
      .prepare(`INSERT INTO work(id,repo,action,number,title,url,verdict,rule,reason,status,created_at,updated_at)
      VALUES ('w','josh/fio','implement_issue',7,'build it','https://example.com','ask','human','ask first','proposed',1,1)`)
      .run();
    expect(tags.search(["kind:message"])).toHaveLength(1);
    expect(tags.search(["kind:action"])[0]?.key).toBe(`action:${action.id}`);
    expect(tags.search(["kind:work"])[0]?.key).toBe("work:w");
    const before = tags.status();
    store.db.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").run(Date.now(), job.id);
    expect(tags.status()).toEqual(before);
    // A write queued before shutdown is still indexed on the next startup.
    store.db.prepare("UPDATE records SET text='new content' WHERE id=?").run(note.id);
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = setup(path);
    const next = new TagStore(reopened.store.db);
    expect(next.search(["sprites"])[0]?.text).toBe("new content");
    const count = next.status().pending;
    new TagStore(reopened.store.db);
    expect(next.status().pending).toBe(count);
    reopened.records.remove(note.id);
    expect(next.search(["sprites"])).toEqual([]);
  });

  it("keeps manual tags through updates and canonicalizes aliases, merges, and renames atomically", () => {
    const { store, records } = setup();
    const tags = new TagStore(store.db);
    tags.define("sprites", ["sprite", "fly sprites"], "Fly compute");
    const a = records.add({ kind: "note", title: "a", text: "a", tags: ["sprite"] });
    const b = records.add({ kind: "note", title: "b", text: "b", tags: ["compute"] });
    tags.tagItem(`record:${a.id}`, ["keep"]);
    tags.relate("compute", "fly", "under");
    tags.merge("compute", "sprites");
    expect(tags.search(["fly sprites"])).toHaveLength(2);
    expect(tags.neighbors("sprite")).toContainEqual({ name: "fly", weight: 1, relation: "under" });
    tags.rename("sprite", "sandboxes");
    tags.rename("sandboxes", "sprite"); // An existing alias can become canonical.
    expect(tags.resolve("compute")).toBe("sprite");
    records.update(a.id, { project: "josh/fio", text: "updated" });
    expect(records.get(a.id)?.tags).toEqual(
      expect.arrayContaining(["sprite", "keep", "repo:josh/fio"]),
    );
    records.update(a.id, { project: "josh/other" });
    expect(records.get(a.id)?.tags).not.toContain("repo:josh/fio");
    expect(tags.search(["compute"]).map((r) => r.key)).toContain(`record:${b.id}`);
    tags.define("other");
    expect(() => tags.define("new", ["fresh", "other"])).toThrow("belongs to");
    expect(tags.resolve("new")).toBeUndefined();
    expect(tags.resolve("fresh")).toBeUndefined();
  });

  it("ranks intersections first, expands explicit and weighted co-occurrence edges, and breaks ties by recency", () => {
    const { store, records } = setup();
    const tags = new TagStore(store.db);
    const add = (title: string, topics: string[], at: number) =>
      records.add({ kind: "note", title, text: title, tags: topics }, at);
    const exact = add("both", ["sprites", "elixir"], 1);
    add("shared once", ["sprites", "erlang"], 2);
    add("shared twice", ["sprites", "beam"], 3);
    add("shared twice again", ["sprites", "beam"], 4);
    const beamOld = add("older related", ["beam"], 5);
    const beamNew = add("newer related", ["beam"], 6);
    add("erlang related", ["erlang"], 7);
    expect(tags.search(["sprites", "elixir"]).map((r) => r.key)).toEqual([`record:${exact.id}`]);
    const hits = tags.search(["sprites", "elixir"], 1);
    expect(hits[0]?.key).toBe(`record:${exact.id}`);
    expect(hits.findIndex((h) => h.key === `record:${beamNew.id}`)).toBeLessThan(
      hits.findIndex((h) => h.key === `record:${beamOld.id}`),
    );
    expect(tags.neighbors("sprites").find((n) => n.name === "beam")?.weight).toBe(2);
    tags.relate("elixir", "beam", "under");
    tags.relate("beam", "vm", "under");
    const vm = add("two hops", ["vm"], 8);
    expect(tags.search(["elixir"], 0).some((h) => h.key === `record:${vm.id}`)).toBe(false);
    expect(tags.search(["elixir"], 2).some((h) => h.key === `record:${vm.id}`)).toBe(true);
    expect(tags.search(["sprites", "unknown"], 1)).toEqual([]);
    expect(tags.mentioned("everything about SPRITES and elixir?")).toEqual(
      expect.arrayContaining(["sprites", "elixir"]),
    );
  });

  it("keeps invalid legacy tags from blocking unrelated writes and rolls back index changes with the source", () => {
    const { store, records } = setup();
    const bad = records.add({
      kind: "note",
      title: "legacy",
      text: "old",
      tags: ["valid", "", "bad\u0000tag"],
    });
    const tags = new TagStore(store.db);
    expect(records.get(bad.id)?.tags).toEqual(["kind:note", "valid"]);
    store.db.exec("BEGIN");
    const rolledBack = records.add({
      kind: "note",
      title: "temporary",
      text: "temporary",
      tags: ["temporary"],
    });
    expect(tags.search(["temporary"])).toHaveLength(1);
    store.db.exec("ROLLBACK");
    expect(records.get(rolledBack.id)).toBeUndefined();
    expect(tags.search(["temporary"])).toEqual([]);
    const next = records.add({ kind: "note", title: "next", text: "okay" });
    expect(records.get(next.id)?.tags).toContain("kind:note");
  });

  it("mirrors labels and changed paths and retains items after they leave the dashboard", () => {
    const { store } = setup();
    const tags = new TagStore(store.db);
    const d = {
      repos: [
        repo("fio", {
          pulls: [pull(73, { labels: ["enhancement"], files: ["src/server/tags.ts"] })],
          issues: [
            {
              number: 1,
              title: "Issue",
              url: "https://example.com/1",
              author: "josh",
              labels: ["bug"],
              linked_prs: [],
              updated_at: new Date().toISOString(),
            },
          ],
        }),
      ],
      fetched_at: 1,
      error: null,
    };
    tags.mirror(d);
    const item = tags.search(["label:enhancement"])[0];
    expect(item?.key).toBe("pr:josh/fio#73");
    expect(item?.tags).toContain("dir:src/server");
    const status = tags.status();
    tags.mirror(d);
    expect(tags.status()).toEqual(status);
    tags.mirror({ repos: [], fetched_at: 2, error: null });
    expect(tags.search(["kind:issue"])).toHaveLength(1);
    expect(tags.search(["kind:pr"])).toHaveLength(1);
  });

  it("writes nothing for items GitHub has not updated, and re-tags one that moved", () => {
    const { store } = setup();
    const tags = new TagStore(store.db);
    const files = Array.from({ length: 100 }, (_, i) => `src/area${i % 7}/file${i}.ts`);
    const pulls = Array.from({ length: 20 }, (_, i) =>
      pull(i + 1, { files, updated_at: "2026-10-24T10:00:00Z" }),
    );
    const d = { repos: [repo("fio", { pulls, issues: [] })], fetched_at: 1, error: null };
    const changes = () =>
      (store.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    tags.mirror(d);
    const before = changes();
    tags.mirror(d);
    expect(changes() - before).toBe(0);
    const moved = {
      ...d,
      repos: [
        repo("fio", {
          pulls: [
            pull(1, { files, labels: ["bug"], updated_at: "2026-10-24T11:00:00Z" }),
            ...pulls.slice(1),
          ],
          issues: [],
        }),
      ],
    };
    tags.mirror(moved);
    expect(tags.search(["label:bug"]).map((x) => x.key)).toEqual(["pr:josh/fio#1"]);
  });
});

describe("topic subagent", () => {
  it("runs independently, prefers the vocabulary, preserves manual tags, and rejects stale responses", async () => {
    const { store, records } = setup();
    const tags = new TagStore(store.db);
    const note = records.add({ kind: "note", title: "compute", text: "content" });
    tags.define("sprites", ["sprite"]);
    tags.tagItem(`record:${note.id}`, ["manual"]);
    const provider = new FakeProvider([]);
    let finish: ((value: Awaited<ReturnType<typeof provider.json>>) => void) | undefined;
    const json = vi.spyOn(provider, "json").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const tagger = new TopicTagger(tags, provider);
    const pending = tagger.tick();
    await tagger.tick();
    expect(json).toHaveBeenCalledTimes(1);
    expect(json.mock.calls[0]?.[0].prompt).toContain('"aliases":["sprite"]');
    records.update(note.id, { text: "different topic" });
    finish?.({
      data: { tags: [topic("old")], merges: [] },
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await pending;
    expect(records.get(note.id)?.tags).not.toContain("old");
    const item = tags.nextTopic();
    expect(item).toBeDefined();
    if (!item) throw new Error("expected topic item");
    tags.finishTopic(item, [topic("sprite")], []);
    expect(records.get(note.id)?.tags).toEqual(expect.arrayContaining(["sprites", "manual"]));
    expect(tags.status().pending).toBe(0);
  });

  it("persists retries and merge proposals without performing model-suggested merges", async () => {
    const { store, records } = setup();
    const tags = new TagStore(store.db);
    records.add({ kind: "research", title: "compute", text: "content" });
    const provider = new FakeProvider([]);
    const json = vi.spyOn(provider, "json").mockRejectedValue(new Error("offline"));
    const tagger = new TopicTagger(tags, provider);
    await tagger.tick();
    expect(tags.status()).toEqual({ pending: 1, failed: 1 });
    await tagger.tick();
    expect(json).toHaveBeenCalledTimes(1);
    expect(new TagStore(store.db).status().failed).toBe(1);
    const item = tags.nextTopic(Date.now() + 120_000);
    if (!item) throw new Error("expected retry item");
    tags.define("sprites");
    tags.define("sprite");
    tags.finishTopic(
      item,
      [topic("sprites")],
      [{ source: "sprite", target: "sprites", reason: "same product" }],
    );
    expect(tags.proposals()).toHaveLength(1);
    expect(tags.resolve("sprite")).toBe("sprite");
    expect(tags.status()).toEqual({ pending: 0, failed: 0 });
  });
});

it("exposes authenticated APIs and capo tools, and retrieves aliases before a turn", async () => {
  const { store, jobs, records, actions, watch } = setup();
  const tags = new TagStore(store.db);
  const note = records.add({
    kind: "research",
    title: "Compute findings",
    text: "A relevant result without the query words.",
    tags: ["sprites"],
  });
  tags.define("sprites", ["fly sprites"]);
  const provider = new FakeProvider([[text("hello"), done()]]);
  const github = new FakeGitHub([repo("fio", { pulls: [pull(1, { labels: ["bug"] })] })]);
  const repos = new RepoList(store.db, ["josh/fio"]);
  const app = createApp(store, {
    token: "secret",
    capo: provider,
    providers: [],
    github,
    dashboard: new DashboardCache(github, () => repos.list()),
    repos,
    jobs,
    watch,
    actions,
    records,
    tags,
    summarizeEvery: 0,
  });
  const auth = { Authorization: "Bearer secret" };
  expect((await app.request("/api/tags")).status).toBe(401);
  expect((await app.request("/api/tags?expand=4", { headers: auth })).status).toBe(400);
  const view = await (await app.request("/api/tags?tags=fly%20sprites", { headers: auth })).json();
  expect(view.items[0].key).toBe(`record:${note.id}`);
  const tools = tagTools(tags);
  const search = tools.find((t) => t.spec.name === "search_by_tags");
  if (!search) throw new Error("missing tag tool");
  expect(JSON.parse(await search.run({ tags: ["sprites"], expand: 0 }))[0].key).toBe(
    `record:${note.id}`,
  );
  await (
    await app.request("/api/chat", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "fly sprites" }),
    })
  ).text();
  expect(provider.requests[0]?.system).toContain("Compute findings");
  expect(provider.requests[0]?.tools?.map((t) => t.name)).toContain("merge_tags");
  const dashboard = await (await app.request("/api/repos", { headers: auth })).json();
  expect(dashboard.repos[0].pulls[0].tags).toContain("label:bug");
});
