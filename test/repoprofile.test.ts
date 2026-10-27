import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { ActionStore } from "../src/server/actions.ts";
import { cite, ProfileLearner, reportLessons, SEED_SYSTEM } from "../src/server/agents/profile.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import type { JsonRequest, Usage } from "../src/server/providers/types.ts";
import { RecordStore } from "../src/server/records.ts";
import {
  keepHand,
  mentionedRepos,
  parseProfile,
  RepoProfiles,
  renderProfile,
} from "../src/server/repoprofile.ts";
import { RepoList } from "../src/server/repos.ts";
import { profileTools } from "../src/server/tools.ts";
import { Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { done, FakeGitHub, FakeProvider, pull, repo, text } from "./fakes.ts";

/** A provider whose structured answers are scripted, one per `json` call. */
class JsonProvider extends FakeProvider {
  answers: unknown[];
  asked: JsonRequest[] = [];
  constructor(answers: unknown[], turns: ConstructorParameters<typeof FakeProvider>[0] = []) {
    super(turns);
    this.answers = answers;
  }
  override async json<T>(
    req: JsonRequest,
    schema: z.ZodType<T>,
  ): Promise<{ data: T; usage: Usage }> {
    this.asked.push(req);
    const next = this.answers.shift();
    if (next === undefined) throw new Error("no scripted answer left");
    return { data: schema.parse(next), usage: { input_tokens: 1, output_tokens: 1 } };
  }
}

const setup = () => {
  const db = new DatabaseSync(":memory:");
  const records = new RecordStore(db);
  return { db, records, profiles: new RepoProfiles(db, records) };
};

const report = (extra: Partial<JobResult> = {}) => JobResult.parse({ done: "did it", ...extra });

describe("profile text", () => {
  it("parses headings loosely and renders the fixed sections in order", () => {
    const s = parseProfile(
      "**Toolchain:**\n- node 24\n\n### hot FILES\n- `a.ts`\n## Commands\n- npm run check",
    );
    expect([...s.keys()]).toEqual(["Toolchain", "Hot files", "Commands"]);
    expect(renderProfile(s)).toBe(
      "## Commands\n- npm run check\n\n## Hot files\n- `a.ts`\n\n## Toolchain\n- node 24",
    );
  });

  it("puts lost hand lines back and trims only learned lines past a section's cap", () => {
    const learned = Array.from({ length: 12 }, (_, i) => `- toolchain ${i}`);
    const s = keepHand(new Map([["Toolchain", learned]]), [
      { section: "Toolchain", line: "- mise install first" },
    ]);
    const lines = s.get("Toolchain") ?? [];
    expect(lines).toContain("- mise install first");
    expect(lines.filter((l) => l.startsWith("- toolchain"))).toHaveLength(6);
    expect(lines).not.toContain("- toolchain 0");
  });

  it("finds managed repos named in a message", () => {
    const repos = ["josh/fio", "josh/parole", "josh/snodo"];
    expect(mentionedRepos("how is fio doing? and josh/parole", repos)).toEqual([
      "josh/fio",
      "josh/parole",
    ]);
    expect(mentionedRepos("the fiord is cold, see snodo-cli", repos)).toEqual([]);
  });
});

describe("repo profiles", () => {
  it("keeps hand lines over learned writes and records each revision with its source", () => {
    const { profiles, records } = setup();
    profiles.write("josh/fio", "## Commands\n- npm test", { source: "lane roll 1" }, 10);
    profiles.write(
      "josh/fio",
      "## Commands\n- npm test\n- npm run check (runs tsc, biome, vitest)",
      { source: "hand", hand: true },
      20,
    );
    // A lane roll that drops the person's line gets it back.
    profiles.write("josh/fio", "## Commands\n- npm run build", { source: "lane roll 2" }, 30);
    const p = profiles.get("josh/fio");
    expect(p?.text).toContain("npm run check (runs tsc, biome, vitest)");
    expect(p?.text).toContain("npm run build");
    expect(p?.text).not.toContain("npm test");
    // A learned removal never takes a hand line.
    profiles.learn(
      "josh/fio",
      { add: [], remove: ["- npm run check (runs tsc, biome, vitest)", "- npm run build"] },
      { source: "job x", job_id: "x" },
      40,
    );
    expect(profiles.get("josh/fio")?.text).toBe(
      "## Commands\n- npm run check (runs tsc, biome, vitest)",
    );
    expect(profiles.revisions("josh/fio").map((r) => [r.n, r.source, r.job_id])).toEqual([
      [4, "job x", "x"],
      [3, "lane roll 2", ""],
      [2, "hand", ""],
      [1, "lane roll 1", ""],
    ]);
    // An unchanged text is not a revision.
    profiles.write("josh/fio", profiles.get("josh/fio")?.text ?? "", { source: "lane roll 3" }, 50);
    profiles.learn("josh/fio", { add: [], remove: [] }, { source: "job y" }, 60);
    expect(profiles.get("josh/fio")?.revision).toBe(4);
    // The current text is one profile record for search.
    const found = records.search("tsc biome vitest", { kind: "profile" });
    expect(found.map((r) => [r.project, r.title])).toEqual([["josh/fio", "Profile of josh/fio"]]);
    expect(records.list({ kind: "profile" })).toHaveLength(1);
    // A store opened on a database whose profiles predate the record kind indexes them.
    const db = new DatabaseSync(":memory:");
    new RepoProfiles(db).write("josh/old", "## Commands\n- make", { source: "lane roll 1" });
    const later = new RecordStore(db);
    new RepoProfiles(db, later);
    expect(later.list({ kind: "profile" }).map((r) => r.project)).toEqual(["josh/old"]);
  });

  it("counts hot files from PR file lists and conflict resolutions", () => {
    const { db, profiles } = setup();
    const jobs = new JobStore(db);
    new Watch(db, jobs, "josh");
    profiles.write("josh/fio", "## Commands\n- npm run check", { source: "seed" }, 1);
    db.prepare(
      `INSERT INTO work (id, repo, action, number, title, url, verdict, rule, reason, status, job_id, created_at, updated_at)
       VALUES ('w1', 'josh/fio', 'resolve_conflicts', 3, 't', 'u', 'act', 'r', 'r', 'done', 'j1', 1, 1)`,
    ).run();
    profiles.hotEveryMs = 0;
    profiles.observe(
      {
        repos: [
          repo("fio", {
            pulls: [
              pull(1, { files: ["src/server/app.ts", "README.md"] }),
              pull(2, { files: ["src/server/app.ts", "src/server/tools.ts"] }),
              pull(3, { files: ["src/server/tools.ts", "src/server/watch.ts"] }),
            ],
          }),
        ],
        fetched_at: 1,
        error: null,
      },
      1000,
    );
    const p = profiles.get("josh/fio");
    expect(p?.source).toBe("hot files");
    expect(p?.text).toContain(
      "## Hot files\n- `src/server/tools.ts`: in 2 of the last 3 PRs, 1 with conflicts resolved\n- `src/server/watch.ts`: in 1 of the last 3 PRs, 1 with conflicts resolved\n- `src/server/app.ts`: in 2 of the last 3 PRs",
    );
    expect(p?.text).not.toContain("README.md");
  });
});

describe("profile migration", () => {
  it("keeps lines written by hand under the previous schema", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE repo_profiles (repo TEXT PRIMARY KEY, text TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE repo_profile_revisions (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    const seed = "## Commands\n- seeded cmd";
    const edited = "## Commands\n- seeded cmd\n- my cmd";
    const ins = db.prepare(
      "INSERT INTO repo_profile_revisions (repo, text, source, at) VALUES (?, ?, ?, ?)",
    );
    ins.run("josh/fio", seed, "seed", 1);
    ins.run("josh/fio", edited, "hand", 2);
    db.prepare("INSERT INTO repo_profiles VALUES (?, ?, ?, ?)").run("josh/fio", edited, "hand", 2);
    const profiles = new RepoProfiles(db);
    expect(profiles.get("josh/fio")?.hand).toEqual([{ section: "Commands", line: "- my cmd" }]);
    const p = profiles.learn(
      "josh/fio",
      { add: [], remove: ["- my cmd", "- seeded cmd"] },
      { source: "job abc" },
    );
    expect(p?.text).toBe("## Commands\n- my cmd");
  });
});

describe("profile learner", () => {
  it("retries the seed after it failed and a learned gotcha made the first profile", async () => {
    const { profiles } = setup();
    const gh = new FakeGitHub();
    gh.setRest("/repos/josh/fio", { default_branch: "main", language: "TypeScript" });
    const provider = new JsonProvider([
      new Error("seed failed"),
      { add: [{ section: "Gotchas", line: "builds need Node 24" }], remove: [] },
      { commands: ["npm run check"], conventions: [], gotchas: [], toolchain: ["Node 24"] },
    ]);
    const json = provider.json.bind(provider);
    provider.json = async (req, schema) => {
      const next = provider.answers[0];
      if (next instanceof Error) {
        provider.answers.shift();
        throw next;
      }
      return json(req, schema);
    };
    const learner = new ProfileLearner({
      profiles,
      provider,
      github: gh,
      repos: () => ["josh/fio"],
    });
    const job = {
      id: "abcdef12-0000",
      kind: "claude-code",
      project: "josh/fio",
      status: "done",
      input: {},
      result: report({ decisions: "Found that builds need Node 24." }),
    } as unknown as Parameters<typeof learner.observe>[0];
    expect(learner.observe(job)).toBe(true);
    await learner.tick();
    expect(profiles.get("josh/fio")?.text).toBe("## Gotchas\n- builds need Node 24 (job abcdef12)");
    expect(profiles.seeded("josh/fio")).toBe(false);
    expect(learner.seed("josh/fio", Date.now() + 2 * 3600_000)).toBe(true);
    await learner.tick();
    expect(profiles.seeded("josh/fio")).toBe(true);
    const text = profiles.get("josh/fio")?.text ?? "";
    expect(text).toContain("- npm run check");
    expect(text).toContain("builds need Node 24");
  });

  it("makes one seed attempt per cooldown across consecutive reports, and the tool asks again for an unseeded profile", async () => {
    const { profiles } = setup();
    const gh = new FakeGitHub();
    gh.setRest("/repos/josh/fio", { default_branch: "main", language: "TypeScript" });
    const provider = new JsonProvider([
      new Error("seed failed"),
      { add: [{ section: "Gotchas", line: "one" }], remove: [] },
      { add: [{ section: "Gotchas", line: "two" }], remove: [] },
      { add: [{ section: "Gotchas", line: "three" }], remove: [] },
    ]);
    const json = provider.json.bind(provider);
    let seedCalls = 0;
    provider.json = async (req, schema) => {
      if (req.system === SEED_SYSTEM) seedCalls++;
      const next = provider.answers[0];
      if (next instanceof Error) {
        provider.answers.shift();
        throw next;
      }
      return json(req, schema);
    };
    const learner = new ProfileLearner({
      profiles,
      provider,
      github: gh,
      repos: () => ["josh/fio"],
    });
    const job = (n: number) =>
      ({
        id: `abcdef1${n}-0000`,
        kind: "claude-code",
        project: "josh/fio",
        status: "done",
        input: {},
        result: report({ decisions: `lesson ${n}` }),
      }) as unknown as Parameters<typeof learner.observe>[0];
    for (const n of [1, 2, 3]) {
      learner.observe(job(n));
      await learner.tick();
    }
    expect(seedCalls).toBe(1);
    expect(profiles.get("josh/fio")).not.toBeNull();
    expect(profiles.seeded("josh/fio")).toBe(false);

    // The tool asks for a seed because the profile is not seeded, though it exists.
    const asked: string[] = [];
    const tools = profileTools(profiles, (repo) => {
      asked.push(repo);
      return learner.seed(repo);
    });
    const get = tools.find((t) => t.spec.name === "get_repo_profile");
    await get?.run({ repo: "josh/fio", revisions: 0 });
    expect(asked).toEqual(["josh/fio"]);
  });

  const github = () => {
    const gh = new FakeGitHub();
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    gh.setRest("/repos/josh/fio", {
      default_branch: "main",
      language: "TypeScript",
      allow_squash_merge: true,
    });
    gh.setRest("/repos/josh/fio/contents/README.md", {
      type: "file",
      encoding: "base64",
      content: b64("Run npm run check before pushing."),
    });
    gh.setRest("/repos/josh/fio/contents/.github/workflows", [
      { name: "ci.yml", path: ".github/workflows/ci.yml", type: "file" },
    ]);
    gh.setRest("/repos/josh/fio/contents/.github/workflows/ci.yml", {
      type: "file",
      encoding: "base64",
      content: b64("run: npm run check"),
    });
    gh.setRest("/repos/josh/fio/pulls", [
      {
        number: 7,
        title: "feat: x",
        merged_at: "2026-10-01",
        body: "## Summary",
        head: { ref: "feat/x" },
        labels: [],
      },
      { number: 8, title: "closed", merged_at: null, body: "", head: { ref: "y" }, labels: [] },
    ]);
    return gh;
  };

  it("seeds a managed repo once, from its files and merged PRs", async () => {
    const { profiles } = setup();
    const provider = new JsonProvider([
      {
        commands: ["npm run check: tsc, Biome, Vitest"],
        conventions: ["Squash merge; conventional-commit titles"],
        gotchas: [],
        toolchain: ["Node 24"],
      },
    ]);
    const learner = new ProfileLearner({
      profiles,
      provider,
      github: github(),
      repos: () => ["josh/fio"],
    });
    expect(learner.seed("someone/else")).toBe(false);
    expect(learner.seed("josh/fio")).toBe(true);
    expect(learner.seed("josh/fio")).toBe(false);
    await learner.tick();
    const material = provider.asked[0]?.prompt ?? "";
    expect(material).toContain("merge methods allowed: squash");
    expect(material).toContain("Run npm run check before pushing.");
    expect(material).toContain("--- .github/workflows/ci.yml");
    expect(material).toContain("#7 feat: x (branch feat/x)");
    expect(material).not.toContain("#8");
    const p = profiles.get("josh/fio");
    expect(p?.source).toBe("seed");
    expect(p?.text).toBe(
      "## Commands\n- npm run check: tsc, Biome, Vitest\n\n## Conventions\n- Squash merge; conventional-commit titles\n\n## Toolchain\n- Node 24",
    );
  });

  it("turns a gotcha in a job report into a revision that cites the job", async () => {
    const { profiles } = setup();
    profiles.write("josh/fio", "## Commands\n- npm run check", { source: "seed" }, 1);
    const provider = new JsonProvider([
      {
        add: [
          { section: "Gotchas", line: "The pre-push hook runs npm run build; allow two minutes." },
        ],
        remove: [],
      },
    ]);
    const learner = new ProfileLearner({
      profiles,
      provider,
      github: new FakeGitHub(),
      repos: () => ["josh/fio"],
    });
    const job = {
      id: "abcdef1234567890",
      kind: "claude-code",
      project: "josh/fio",
      status: "done",
      input: { action: "implement_issue", number: 12 },
      error: null,
    };
    expect(learner.observe({ ...job, result: report() })).toBe(false);
    expect(
      learner.observe({ ...job, result: report({ blockers: "the push hook timed out once" }) }),
    ).toBe(true);
    await learner.tick();
    expect(provider.asked[0]?.prompt).toContain("Blockers: the push hook timed out once");
    expect(provider.asked[0]?.prompt).toContain("## Commands\n- npm run check");
    const p = profiles.get("josh/fio");
    expect(p?.text).toContain(
      "## Gotchas\n- The pre-push hook runs npm run build; allow two minutes (job abcdef12)",
    );
    expect(p?.job_id).toBe(job.id);
    expect(profiles.revisions("josh/fio")[0]).toMatchObject({
      source: "job abcdef12 (claude-code implement_issue)",
      job_id: job.id,
    });
  });

  it("reads lessons only from decisions, blockers, and attention", () => {
    const base = { id: "j", kind: "codex", project: "p", status: "failed", input: {} };
    expect(reportLessons({ ...base, result: report({ next: "more" }) })).toBeNull();
    expect(
      reportLessons({
        ...base,
        result: report({
          attention: [
            {
              id: "a",
              kind: "question",
              text: "which node?",
              options: [],
              recommended: null,
              answer: null,
            },
          ],
        }),
      }),
    ).toContain("- question: which node?");
    expect(cite("Gotchas", "flaky test, see #12", "abcdef123")).toBe("flaky test, see #12");
    expect(cite("Commands", "npm test", "abcdef123")).toBe("npm test");
  });
});

describe("profiles in jobs and turns", () => {
  const build = (provider: FakeProvider) => {
    const store = new Store(":memory:");
    const github = new FakeGitHub([repo("fio"), repo("parole")]);
    const jobs = new JobStore(store.db);
    const records = new RecordStore(store.db);
    const repos = new RepoList(store.db, ["josh/fio", "josh/parole"]);
    const profiles = new RepoProfiles(store.db, records);
    const seeds: string[] = [];
    const observed: string[] = [];
    const app = createApp(store, {
      token: "",
      jobs,
      watch: new Watch(store.db, jobs, "josh"),
      actions: new ActionStore(store.db),
      records,
      profiles,
      learner: {
        seed: (r) => {
          seeds.push(r);
          return true;
        },
        observe: (j) => {
          observed.push(j.id);
          return true;
        },
      },
      summarizeEvery: 0,
      capo: provider,
      providers: [{ id: "fake", model: "fake-1", configured: true }],
      github,
      dashboard: new DashboardCache(github, () => repos.list()),
      repos,
    });
    return { app, jobs, profiles, seeds, observed };
  };
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const claim = {
    place: "local",
    kinds: ["claude-code"],
    credentials: ["gh", "claude"],
    repos: ["josh/fio", "josh/parole"],
    max_jobs: 2,
    running: 0,
    wait_ms: 10,
  };

  it("puts the profile ahead of an agent job's prompt at claim, and queues a seed when missing", async () => {
    const { app, jobs, profiles, seeds, observed } = build(new FakeProvider([]));
    profiles.write("josh/fio", "## Gotchas\n- the build needs Node 24", { source: "seed" });
    const job = jobs.enqueue({
      project: "josh/fio",
      kind: "claude-code",
      input: { repo: "josh/fio", prompt: "Implement issue josh/fio#1." },
      needs: { repos: ["josh/fio"], credentials: ["claude"] },
    });
    const claimed = await (await app.request("/api/workers/mac/claim", post(claim))).json();
    expect(claimed.job.id).toBe(job.id);
    expect(claimed.job.input.prompt).toBe(
      "What fio has learned about josh/fio (its repo profile, revision 1). The repo's own files win where they disagree:\n\n## Gotchas\n- the build needs Node 24\n\nImplement issue josh/fio#1.",
    );
    // The stored job keeps its own prompt, so a retry reads the profile afresh.
    expect(jobs.get(job.id)?.input.prompt).toBe("Implement issue josh/fio#1.");
    expect(jobs.eventsOf(job.id).map((e) => e.text)).toContain("repo profile revision 1 included");
    jobs.enqueue({
      project: "josh/parole",
      kind: "claude-code",
      input: { repo: "josh/parole", prompt: "Review." },
      needs: { repos: ["josh/parole"], credentials: ["claude"] },
    });
    const second = await (await app.request("/api/workers/mac/claim", post(claim))).json();
    expect(second.job.input.prompt).toBe("Review.");
    expect(seeds).toEqual(["josh/parole"]);
    // A finished report goes to the learner.
    jobs.finish(job.id, { result: report({ blockers: "hook timed out" }) });
    expect(observed).toEqual([job.id]);
  });

  it("gives a turn the profile of each repo it names, and serves profiles over the API", async () => {
    const provider = new FakeProvider([[text("ok"), done()]]);
    const { app, profiles } = build(provider);
    profiles.write("josh/fio", "## Commands\n- npm run check", { source: "seed" });
    await (
      await app.request("/api/chat", post({ text: "what does fio run before a push?" }))
    ).text();
    const system = provider.requests[0]?.system ?? "";
    expect(system).toContain("What fio has learned about josh/fio");
    expect(system).toContain("## Commands\n- npm run check");
    expect(system).not.toContain("about josh/parole");
    const put = await app.request("/api/profiles/josh/fio", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "## Commands\n- npm run check\n- npm run build" }),
    });
    expect((await put.json()).hand).toEqual([{ section: "Commands", line: "- npm run build" }]);
    const got = await (await app.request("/api/profiles/josh/fio")).json();
    expect(got.revisions.map((r: { source: string }) => r.source)).toEqual(["hand", "seed"]);
    expect((await app.request("/api/profiles/josh/parole")).status).toBe(404);
  });

  it("reads a profile with get_repo_profile", async () => {
    const { profiles } = setup();
    profiles.write("josh/fio", "## Toolchain\n- Node 24", { source: "seed" }, 1000);
    const [get] = profileTools(profiles, () => true);
    const out = JSON.parse((await get?.run({ repo: "josh/fio" })) ?? "{}");
    expect(out.text).toBe("## Toolchain\n- Node 24");
    expect(out.revisions).toEqual([
      { n: 1, source: "seed", job_id: "", at: new Date(1000).toISOString() },
    ]);
    const missing = JSON.parse((await get?.run({ repo: "josh/parole" })) ?? "{}");
    expect(missing).toEqual({
      repo: "josh/parole",
      profile: null,
      note: "no profile yet; a seed is queued",
    });
  });
});
