import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { JobStore } from "../src/server/jobs.ts";
import { Lanes, tokenCounts } from "../src/server/lanes.ts";
import { RepoSettingsStore } from "../src/server/settings.ts";
import { Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import type { Dashboard } from "../src/shared/schema.ts";
import { pull, repo } from "./fakes.ts";

const dash = (repos: Dashboard["repos"]): Dashboard => ({ repos, fetched_at: 1, error: null });
const issue = (number: number) => ({
  number,
  title: `feat: ${number}`,
  url: `u${number}`,
  author: "josh",
  labels: ["p1", "size/small"],
  linked_prs: [],
  updated_at: "",
});
const mac = {
  place: "local" as const,
  kinds: ["claude-code", "codex", "check", "lane"],
  credentials: ["gh", "claude", "codex"],
  repos: ["josh/snodo"],
  max_jobs: 4,
  running: 0,
  cpus: 1,
  free_mb: 1,
  wait_ms: 0,
};

const setup = () => {
  const db = new DatabaseSync(":memory:");
  const jobs = new JobStore(db);
  const lanes = new Lanes(db);
  const settings = new RepoSettingsStore(db);
  const w = new Watch(db, jobs, "josh", { lanes, settings });
  return { db, jobs, lanes, settings, w };
};

describe("lane setting and profile", () => {
  it("defaults to cold, keeps the time a repo turned resident, and keeps profile revisions", () => {
    const { lanes } = setup();
    expect(lanes.mode("josh/snodo")).toBe("cold");
    expect(lanes.resident("josh/snodo", "implement_issue")).toBe(false);
    lanes.set("josh/snodo", "resident", 1000);
    lanes.set("josh/snodo", "resident", 2000);
    expect(lanes.get("josh/snodo")).toEqual({
      repo: "josh/snodo",
      mode: "resident",
      updated_at: 1000,
    });
    expect(lanes.resident("josh/snodo", "implement_issue")).toBe(true);
    expect(lanes.resident("josh/snodo", "review_pr")).toBe(false);
    lanes.setProfile("josh/snodo", "## Commands\nmix test", "lane roll 1", 10);
    lanes.setProfile("josh/snodo", "## Commands\nmix test --cover", "hand", 20);
    expect(lanes.profile("josh/snodo")?.text).toContain("--cover");
    expect(lanes.revisions("josh/snodo").map((r) => r.source)).toEqual(["hand", "lane roll 1"]);
  });
});

describe("lane mailbox", () => {
  it("applies per-repo settings before routing work to a resident lane", async () => {
    const { jobs, lanes, settings, w } = setup();
    lanes.set("josh/snodo", "resident");
    const state = dash([
      repo("snodo", { private: false, pulls: [], issues: [issue(50), issue(51)] }),
    ]);
    await w.tick(state, 1000);
    expect(jobs.list({ status: "queued" })).toHaveLength(0);
    expect(w.proposals()).toHaveLength(2);

    settings.set("josh/snodo", "implement", "act", { private: false, by: "page" });
    await w.tick(state, 2000);
    expect(w.proposals()).toHaveLength(0);
    const queued = jobs.list({ status: "queued" });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.kind).toBe("lane");
    expect(((queued[0]?.input.items ?? []) as { number: number }[]).map((i) => i.number)).toEqual([
      50, 51,
    ]);

    settings.set("josh/snodo", "implement", "off", { private: false, by: "page" });
    const touched = await w.tick(
      dash([repo("snodo", { private: false, pulls: [], issues: [issue(52)] })]),
      3000,
    );
    expect(touched).toContainEqual(
      expect.objectContaining({ number: 52, status: "skipped", rule: "setting-off" }),
    );
    expect(jobs.queuedLane("josh/snodo")?.input.items).toHaveLength(2);
  });

  it("batches building work for a resident repo while checks and reviews stay cold", async () => {
    const { jobs, lanes, w } = setup();
    lanes.set("josh/snodo", "resident");
    const r = repo("snodo", {
      pulls: [
        pull(40, { checks: "failure" }),
        pull(41, { checks: "none", body: "Built by fio (codex)" }),
      ],
      issues: [issue(50), issue(51), issue(52), issue(53)],
    });
    await w.tick(dash([r]), 1000);
    const queued = jobs.list({ status: "queued" });
    const lane = queued.filter((j) => j.kind === "lane");
    expect(lane).toHaveLength(1);
    // The fix and two issues fill the batch of three; the fourth issue waits for room.
    expect(
      ((lane[0]?.input.items ?? []) as { action: string; number: number }[]).map((i) => [
        i.action,
        i.number,
      ]),
    ).toEqual([
      ["fix_checks", 40],
      ["implement_issue", 50],
      ["implement_issue", 51],
    ]);
    // The cold slot still runs fio's own check of #41 alongside the lane.
    expect(queued.filter((j) => j.kind !== "lane").map((j) => [j.kind, j.input.number])).toEqual([
      ["check", 41],
    ]);
    // Every lane item has its work row pointing at the lane job.
    expect(w.list().filter((x) => x.job_id === lane[0]?.id)).toHaveLength(3);

    // Claimed, the next items start a new mailbox; a second lane job is not claimed while one runs.
    // Oldest first: the lane job, then the cold check; a second lane job is not claimed while one runs.
    const first = jobs.claim("mac", mac);
    expect(first?.kind).toBe("lane");
    expect(jobs.claim("mac", { ...mac, running: 1 })?.kind).toBe("check");
    await w.tick(dash([r]), 2000);
    const next = jobs.queuedLane("josh/snodo");
    expect(((next?.input.items ?? []) as { number: number }[]).map((i) => i.number)).toEqual([
      52, 53,
    ]);
    expect(jobs.claim("mac", { ...mac, running: 2 })).toBeUndefined();

    // When the lane job finishes, its items' work rows follow it, and the next batch is claimable.
    jobs.finish(first?.id ?? "", { result: JobResult.parse({ done: "three items" }) });
    expect(
      w
        .list()
        .filter((x) => x.job_id === first?.id)
        .map((x) => x.status),
    ).toEqual(["done", "done", "done"]);
    expect(jobs.claim("mac", { ...mac, running: 1 })?.id).toBe(next?.id);
  });

  it("leaves a cold repo's work as one cold job per tick", async () => {
    const { jobs, w } = setup();
    await w.tick(dash([repo("snodo", { pulls: [], issues: [issue(50), issue(51)] })]), 1000);
    expect(jobs.list({ status: "queued" }).map((j) => j.kind)).toEqual(["claude-code"]);
  });
});

describe("lane report", () => {
  it("compares the lane period with the same length of time before it", () => {
    const { db, jobs, lanes } = setup();
    const day = 86_400_000;
    lanes.set("josh/snodo", "resident", 10 * day);
    // Before: two cold implement jobs, one failed. During: one lane job with three items.
    const cold = (at: number, error?: string) => {
      const j = jobs.enqueue({
        project: "josh/snodo",
        kind: "codex",
        input: { repo: "josh/snodo", prompt: "p", action: "implement_issue", number: at },
        needs: {},
      });
      db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(at, j.id);
      jobs.addEvents(j.id, [
        { type: "usage", text: "", data: { input_tokens: 1000, output_tokens: 100 } },
      ]);
      db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(j.id);
      jobs.finish(
        j.id,
        error ? { error } : { result: JobResult.parse({ done: "ok" }) },
        at + 600_000,
      );
    };
    cold(7 * day);
    cold(8 * day, "boom");
    const lane = jobs.enqueue({
      project: "josh/snodo",
      kind: "lane",
      input: { repo: "josh/snodo", items: [{}, {}, {}] },
      needs: {},
    });
    db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(11 * day, lane.id);
    jobs.addEvents(lane.id, [
      { type: "usage", text: "", data: { input_tokens: 1500, output_tokens: 300 } },
    ]);
    db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(lane.id);
    jobs.finish(lane.id, { result: JobResult.parse({ done: "ok" }) }, 11 * day + 1_200_000);
    const r = lanes.report("josh/snodo", 14 * day);
    expect(r.since).toBe(10 * day);
    expect(r.lane).toMatchObject({
      jobs: 1,
      items: 3,
      tokens: 1800,
      tokens_per_item: 600,
      median_minutes: 20,
    });
    expect(r.before).toMatchObject({
      jobs: 2,
      items: 2,
      failed_items: 1,
      tokens: 2200,
      tokens_per_item: 1100,
      median_minutes: 10,
    });
  });
});

describe("token counts", () => {
  it("counts cached input the same way for Claude and Codex", () => {
    expect(
      tokenCounts({
        provider: "claude-code",
        input_tokens: 158,
        output_tokens: 73_853,
        cache_read_input_tokens: 8_652_734,
        cache_creation_input_tokens: 1000,
      }),
    ).toEqual({ total: 8_727_745, fresh: 75_011, missingCache: false });
    expect(
      tokenCounts({
        provider: "codex",
        input_tokens: 30_000,
        cached_input_tokens: 20_000,
        output_tokens: 700,
      }),
    ).toEqual({ total: 30_700, fresh: 10_700, missingCache: false });
    // A Claude job recorded before cache reads were kept.
    expect(tokenCounts({ input_tokens: 10, output_tokens: 5 }).missingCache).toBe(true);
  });
});
