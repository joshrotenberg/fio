import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import {
  addResearchRevision,
  needsConfirmation,
  researchPrompt,
  startResearch,
} from "../src/server/agents/research.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { ResearchStore } from "../src/server/research.ts";
import { startResearchTool } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import { performWrite, writeNote } from "../src/server/writes.ts";
import type { JobResult } from "../src/shared/jobs.ts";
import { StartResearch } from "../src/shared/research.ts";
import type { JobKind } from "../src/worker/kinds/types.ts";
import { runWorker, type WorkerConfig } from "../src/worker/worker.ts";
import { done, FakeGitHub, FakeProvider, text } from "./fakes.ts";

const root = mkdtempSync(join(tmpdir(), "fio-research-job-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fresh = () => {
  const store = new Store(":memory:");
  const records = new RecordStore(store.db);
  const research = new ResearchStore(store.db, records);
  const jobs = new JobStore(store.db);
  return { store, records, research, jobs };
};

const report = (o: Partial<JobResult> = {}): JobResult => ({
  done: "answered",
  next: "",
  blockers: "",
  decisions: "",
  snippet: "",
  attention: [],
  artifacts: { commits: [], prs: [], files: [] },
  ...o,
});

/** Claim every queued job, so it can be finished. */
const claimAll = (jobs: JobStore) => {
  const w = {
    place: "local" as const,
    kinds: ["subagent", "claude-code", "codex"],
    credentials: ["claude", "codex"],
    repos: ["josh/fio"],
    max_jobs: 50,
    running: 0,
    cpus: 0,
    free_mb: 0,
    wait_ms: 0,
  };
  while (jobs.claim("w", w));
};

const req = (o: Record<string, unknown>) => StartResearch.parse(o);

describe("StartResearch", () => {
  it("takes a question, a follow-up on a name, or a name alone, and checks the mode's needs", () => {
    expect(req({ question: "Can a Sprite wake on OTP?" }).mode).toBe("write-up");
    expect(() => req({})).toThrow(/a new question, or the name/);
    expect(() => req({ question: "q", follow_up: "f", name: "a" })).toThrow(/exclusive/);
    expect(() => req({ question: "q", mode: "read" })).toThrow(/needs a repo/);
    expect(() => req({ question: "q", repo: "josh/fio" })).toThrow(/use mode read/);
    expect(req({ name: "a", follow_up: "and at five nodes?" }).follow_up).toBe(
      "and at five nodes?",
    );
  });

  it("asks for confirmation for a prototype or a budget above the default", () => {
    expect(needsConfirmation(req({ question: "q" }))).toBeNull();
    expect(needsConfirmation(req({ question: "q", mode: "read", repo: "josh/fio" }))).toBeNull();
    expect(needsConfirmation(req({ question: "q", budget: { minutes: 30 } }))).toBeNull();
    expect(needsConfirmation(req({ question: "q", mode: "prototype", repo: "josh/fio" }))).toMatch(
      /prototype/,
    );
    expect(needsConfirmation(req({ question: "q", budget: { minutes: 90 } }))).toMatch(/budget/);
    expect(needsConfirmation(req({ question: "q", budget: { tokens: 2_000_000 } }))).toMatch(
      /budget/,
    );
  });
});

describe("researchPrompt", () => {
  it("carries the question, the current text and follow-up, the mode's rules, and the format", () => {
    const { research } = fresh();
    const { document } = research.write({ question: "Is X fast?", text: "## Answer\n\nYes." });
    const p = researchPrompt({
      document,
      current: research.current(document.name),
      follow_up: "What about at five nodes?",
      mode: "read",
      repo: "josh/fio",
      budget: { minutes: 10 },
    });
    expect(p).toContain("Question: Is X fast?");
    expect(p).toContain("revision 1");
    expect(p).toContain("## Answer\n\nYes.");
    expect(p).toContain("Follow-up: What about at five nodes?");
    expect(p).toContain("RESEARCH.md");
    expect(p).toContain("josh/fio");
    expect(p).toContain("10 minutes");
    expect(p).toContain("500000 tokens");
    expect(p).toContain("## Open questions");
    expect(p).not.toContain(String.fromCharCode(0x2014));
    const w = researchPrompt({ document, mode: "write-up" });
    expect(w).toContain("document field");
    expect(w).not.toContain("RESEARCH.md");
    expect(w).not.toContain("<current>");
  });
});

describe("startResearch", () => {
  it("creates the document for a new question and queues a write-up on a subagent", () => {
    const { research, jobs } = fresh();
    const { job, document } = startResearch(
      { research, jobs },
      req({ question: "Can a Sprite wake on OTP?", project: "josh/fio" }),
    );
    expect(document).toMatchObject({
      name: "can-a-sprite-wake-on-otp",
      status: "open",
      revisions: 0,
    });
    expect(job).toMatchObject({ kind: "subagent", project: "josh/fio", status: "queued" });
    expect(job.input).toMatchObject({
      research: document.name,
      mode: "write-up",
      budget: { minutes: 30, tokens: 500_000 },
      profile: { tier: "mid", effort: "medium" },
    });
    expect(String(job.input.prompt)).toContain("Can a Sprite wake on OTP?");
  });

  it("queues read and prototype jobs on a harness with the repo as a need", () => {
    const { research, jobs } = fresh();
    const { job } = startResearch(
      { research, jobs },
      req({
        question: "How does the watch loop pick work?",
        mode: "read",
        repo: "josh/fio",
        harness: "codex",
        profile: { tier: "strong" },
      }),
    );
    expect(job).toMatchObject({ kind: "codex", harness: "codex", project: "josh/fio" });
    expect(job.needs).toEqual({ repos: ["josh/fio"], credentials: ["codex"] });
    expect(job.input).toMatchObject({
      repo: "josh/fio",
      mode: "read",
      profile: { tier: "strong", effort: "medium" },
    });
  });

  it("runs a follow-up with the current revision, and refuses what cannot run", () => {
    const { research, jobs } = fresh();
    research.write({ name: "otp", question: "OTP?", text: "## Answer\n\nFirst." });
    const { job } = startResearch(
      { research, jobs },
      req({ name: "otp", follow_up: "With the Tasks API hold?" }),
    );
    expect(job.input.follow_up).toBe("With the Tasks API hold?");
    expect(String(job.input.prompt)).toContain("First.");
    expect(() =>
      startResearch({ research, jobs }, req({ name: "otp", follow_up: "again" })),
    ).toThrow(/already queued on otp/);
    expect(() => startResearch({ research, jobs }, req({ name: "nope" }))).toThrow(
      /no research nope/,
    );
    expect(() => startResearch({ research, jobs }, req({ name: "otp", question: "OTP?" }))).toThrow(
      /exists; ask a follow_up/,
    );
    expect(() => startResearch({ research, jobs }, req({ question: "q", sprites: true }))).toThrow(
      /Sprites/,
    );
  });
});

describe("addResearchRevision", () => {
  it("adds a finished job's write-up as the next revision and links its PRs, once", () => {
    const { research, jobs } = fresh();
    research.write({ name: "otp", question: "OTP?", text: "## Answer\n\nFirst." });
    const { job } = startResearch({ research, jobs }, req({ name: "otp", follow_up: "Cost?" }));
    claimAll(jobs);
    const finished = jobs.finish(job.id, {
      result: report({
        document: "## Answer\n\nCheaper than it looked.",
        artifacts: { commits: [], prs: ["https://github.com/josh/fio/pull/7"], files: [] },
      }),
    });
    expect(addResearchRevision(research, finished)).toEqual({ name: "otp", revision: 2 });
    expect(addResearchRevision(research, finished)).toBeNull();
    expect(research.current("otp")).toMatchObject({
      n: 2,
      prompt: "Cost?",
      job_id: job.id,
      text: "## Answer\n\nCheaper than it looked.",
    });
    expect(research.get("otp")).toMatchObject({ status: "answered", links: ["josh/fio#7"] });
  });

  it("leaves the document unchanged without a write-up or when the job failed", () => {
    const { research, jobs } = fresh();
    const a = startResearch({ research, jobs }, req({ question: "Q one?" }));
    const b = startResearch({ research, jobs }, req({ question: "Q two?" }));
    claimAll(jobs);
    expect(addResearchRevision(research, jobs.finish(a.job.id, { result: report() }))).toBeNull();
    expect(addResearchRevision(research, jobs.finish(b.job.id, { error: "boom" }))).toBeNull();
    expect(research.get(a.document.name)).toMatchObject({ status: "open", revisions: 0 });
    expect(research.get(b.document.name)).toMatchObject({ status: "open", revisions: 0 });
  });
});

describe("start_research tool", () => {
  it("starts a write-up at once and proposes a prototype, which confirming queues", async () => {
    const { store, research, jobs } = fresh();
    const actions = new ActionStore(store.db);
    const proposed: string[] = [];
    const t = startResearchTool(research, jobs, actions, (id) => proposed.push(id));
    const now = JSON.parse(await t.run({ question: "Why is the bundle large?" }));
    expect(now).toMatchObject({ kind: "subagent", status: "queued", mode: "write-up" });
    expect(proposed).toEqual([]);

    const later = JSON.parse(
      await t.run({ question: "Does sccache help?", mode: "prototype", repo: "josh/fio" }),
    );
    expect(later).toMatchObject({ status: "awaiting confirmation" });
    expect(proposed).toEqual([later.proposed]);
    const card = actions.get(later.proposed);
    expect(card?.summary).toMatch(/prototype in josh\/fio/);
    expect(card?.summary).toMatch(/budget 30 min/);
    expect(card?.summary).toMatch(/no Sprites/);
    expect(research.list().map((d) => d.question)).toEqual(["Why is the bundle large?"]);

    const a = await actions.confirm(later.proposed, (x) =>
      performWrite(new FakeGitHub([]), x, undefined, jobs, research),
    );
    expect(a?.status).toBe("done");
    expect(a && writeNote(a)).toMatch(
      /Started research job .* \(prototype on (claude-code|codex)\)/,
    );
    const queued = jobs.get(String(a?.result?.id));
    expect(queued?.input).toMatchObject({ mode: "prototype", repo: "josh/fio" });
    expect(research.get(String(a?.result?.research))?.question).toBe("Does sccache help?");
  });

  it("refuses a prototype card while a job is queued or running on the document", async () => {
    const { store, research, jobs } = fresh();
    const actions = new ActionStore(store.db);
    const proposed: string[] = [];
    const t = startResearchTool(research, jobs, actions, (id) => proposed.push(id));
    const { document } = startResearch({ research, jobs }, req({ question: "Q?" }));
    const input = { name: document.name, follow_up: "Try it", mode: "prototype", repo: "josh/fio" };
    await expect(t.run(input)).rejects.toThrow(/already queued/);
    claimAll(jobs);
    await expect(t.run(input)).rejects.toThrow(/already running/);
    expect(proposed).toEqual([]);
  });

  it("proposes a bigger budget, and refuses Sprites and unknown names before proposing", async () => {
    const { store, research, jobs } = fresh();
    const actions = new ActionStore(store.db);
    const t = startResearchTool(research, jobs, actions, () => {});
    const big = JSON.parse(await t.run({ question: "q", budget: { minutes: 120 } }));
    expect(big.why).toMatch(/budget/);
    await expect(t.run({ question: "q", sprites: true })).rejects.toThrow(/Sprites/);
    await expect(
      t.run({ name: "missing", follow_up: "f", mode: "prototype", repo: "josh/fio" }),
    ).rejects.toThrow(/no research missing/);
    expect(jobs.list()).toEqual([]);
  });
});

describe("a research job end to end", () => {
  const app = () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    const records = new RecordStore(store.db);
    const research = new ResearchStore(store.db, records);
    const github = new FakeGitHub([]);
    const a = createApp(store, {
      token: "t",
      capo: new FakeProvider([[text("x"), done()]]),
      providers: [],
      github,
      dashboard: new DashboardCache(github, () => []),
      repos: new RepoList(store.db),
      jobs,
      watch: new Watch(store.db, jobs, "josh"),
      actions: new ActionStore(store.db),
      records,
      research,
      summarizeEvery: 0,
    });
    const fetch = ((url: string, init?: RequestInit) =>
      a.request(url.replace("http://capo", ""), init)) as typeof globalThis.fetch;
    const cfg: WorkerConfig = {
      id: "w1",
      url: "http://capo",
      token: "t",
      place: "local",
      dataDir: "/nonexistent",
      maxJobs: 2,
      credentials: ["claude"],
      repos: ["josh/fio"],
      tools: [],
      autoProvision: false,
      waitMs: 10,
      rules: "",
    };
    const dir = mkdtempSync(join(root, "wt-"));
    const checkouts = {
      worktree: async () => dir,
      release: async () => {},
      cacheEnv: () => ({}),
      changedFiles: async () => ["RESEARCH.md", "src/tried.ts"],
    };
    return { jobs, research, fetch, cfg, dir, checkouts };
  };

  it("reads RESEARCH.md from the worktree into the report and adds the revision", async () => {
    const { jobs, research, fetch, cfg, dir, checkouts } = app();
    const agent: JobKind = {
      name: "claude-code",
      needs: (input) => ({ repos: [String(input.repo)] }),
      async run(input, ctx) {
        expect(String(input.prompt)).toContain("RESEARCH.md");
        writeFileSync(join(ctx.repoPath("josh/fio"), "RESEARCH.md"), "## Answer\n\nIt does.\n");
        return { ...report({ done: "It does." }) };
      },
    };
    const { job, document } = startResearch(
      { research, jobs },
      req({
        question: "Does sccache help?",
        mode: "prototype",
        repo: "josh/fio",
        harness: "claude-code",
      }),
    );
    await runWorker(cfg, { kinds: [agent], fetch, checkouts }, { stopWhenIdle: true });
    const finished = jobs.get(job.id);
    expect(finished?.status).toBe("done");
    expect(finished?.result?.document).toBe("## Answer\n\nIt does.\n");
    expect(finished?.result?.artifacts.files).toEqual(["src/tried.ts"]);
    expect(research.get(document.name)).toMatchObject({ status: "answered", revisions: 1 });
    expect(research.current(document.name)).toMatchObject({ job_id: job.id });
    rmSync(dir, { recursive: true, force: true });
  });

  const protoJob = (jobs: JobStore, research: ResearchStore) =>
    startResearch(
      { research, jobs },
      req({ question: "Does it?", mode: "prototype", repo: "josh/fio", harness: "claude-code" }),
    );

  it("prefers fresh RESEARCH.md over a blank or placeholder report document", async () => {
    for (const [reported, previous] of [
      ["", ""],
      ["  \n ", ""],
      ["Written to RESEARCH.md", ""],
      ["Written to RESEARCH.md", "Old answer"],
    ]) {
      const { jobs, research, fetch, cfg, dir, checkouts } = app();
      if (previous) writeFileSync(join(dir, "RESEARCH.md"), previous);
      const agent: JobKind = {
        name: "claude-code",
        needs: () => ({ repos: ["josh/fio"] }),
        async run(_input, ctx) {
          writeFileSync(join(ctx.repoPath("josh/fio"), "RESEARCH.md"), "## Answer\n\nYes.\n");
          return { ...report({ done: "x" }), document: reported };
        },
      };
      const { job, document } = protoJob(jobs, research);
      await runWorker(cfg, { kinds: [agent], fetch, checkouts }, { stopWhenIdle: true });
      expect(jobs.get(job.id)?.result?.document).toBe("## Answer\n\nYes.\n");
      expect(research.get(document.name)).toMatchObject({ revisions: 1 });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the report document when RESEARCH.md is unchanged", async () => {
    const { jobs, research, fetch, cfg, dir, checkouts } = app();
    writeFileSync(join(dir, "RESEARCH.md"), "old text\n");
    const agent: JobKind = {
      name: "claude-code",
      needs: () => ({ repos: ["josh/fio"] }),
      run: async () => ({ ...report(), document: "## Answer\n\nNew answer.\n" }),
    };
    const { job, document } = protoJob(jobs, research);
    await runWorker(cfg, { kinds: [agent], fetch, checkouts }, { stopWhenIdle: true });
    expect(jobs.get(job.id)?.result?.document).toBe("## Answer\n\nNew answer.\n");
    expect(research.get(document.name)).toMatchObject({ revisions: 1 });
    rmSync(dir, { recursive: true, force: true });
  });

  it("ignores a RESEARCH.md that was there before the job and was not changed", async () => {
    const { jobs, research, fetch, cfg, dir, checkouts } = app();
    writeFileSync(join(dir, "RESEARCH.md"), "old text\n");
    const agent: JobKind = {
      name: "claude-code",
      needs: () => ({ repos: ["josh/fio"] }),
      run: async () => report({ done: "x" }),
    };
    const { job, document } = protoJob(jobs, research);
    await runWorker(cfg, { kinds: [agent], fetch, checkouts }, { stopWhenIdle: true });
    expect(jobs.get(job.id)?.result?.document).toBeUndefined();
    expect(research.get(document.name)).toMatchObject({ revisions: 0 });
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not start the harness when the budget ran out during checkout", async () => {
    const { jobs, fetch, cfg, checkouts } = app();
    let started = false;
    const kind: JobKind = {
      name: "claude-code",
      needs: () => ({ repos: ["josh/fio"] }),
      run: async () => {
        started = true;
        return report({ done: "x" });
      },
    };
    const j = jobs.enqueue({
      project: "research",
      kind: "claude-code",
      input: { research: "x", prompt: "p", budget: { minutes: 0.001 } },
      needs: {},
    });
    const slow = {
      ...checkouts,
      worktree: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return checkouts.worktree();
      },
    };
    await runWorker(cfg, { kinds: [kind], fetch, checkouts: slow }, { stopWhenIdle: true });
    expect(started).toBe(false);
    expect(jobs.get(j.id)).toMatchObject({
      status: "failed",
      error: "stopped at its budget of 0.001 minutes",
    });
  });

  it("fails a job that returns a report after its budget ran out", async () => {
    const { jobs, fetch, cfg, checkouts } = app();
    const kind: JobKind = {
      name: "subagent",
      run: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return report({ done: "x" });
      },
    };
    const j = jobs.enqueue({
      project: "research",
      kind: "subagent",
      input: { research: "x", prompt: "p", budget: { minutes: 0.001 } },
      needs: {},
    });
    await runWorker(cfg, { kinds: [kind], fetch, checkouts }, { stopWhenIdle: true });
    expect(jobs.get(j.id)).toMatchObject({ status: "failed" });
  });

  it("stops a job at its budget's minutes", async () => {
    const { jobs, fetch, cfg, checkouts } = app();
    const slow: JobKind = {
      name: "subagent",
      run: (_input, ctx) =>
        new Promise((_resolve, reject) =>
          ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    };
    const j = jobs.enqueue({
      project: "research",
      kind: "subagent",
      input: { research: "x", prompt: "p", budget: { minutes: 0.001 } },
      needs: {},
    });
    await runWorker(cfg, { kinds: [slow], fetch, checkouts }, { stopWhenIdle: true });
    expect(jobs.get(j.id)).toMatchObject({
      status: "failed",
      error: "stopped at its budget of 0.001 minutes",
    });
  });
});
