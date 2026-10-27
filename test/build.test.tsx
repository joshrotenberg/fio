import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { EnvironmentPanels } from "../src/client/components/Panels.tsx";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Deployment, readBuild, renderBuild } from "../src/server/build.ts";
import { Store } from "../src/server/db.ts";
import { Deployer, deployConfig } from "../src/server/deploy.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { Watch } from "../src/server/watch.ts";
import { type Build, Status } from "../src/shared/schema.ts";
import { deployKind, type Exec } from "../src/worker/kinds/deploy.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";
import { done, FakeGitHub, FakeProvider, text } from "./fakes.ts";

const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const COMPARE = `/repos/josh/fio/compare/${SHA}...main`;
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "fio-build-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readBuild", () => {
  it("reads build.json from deploy.sh first", () => {
    const root = tmp();
    writeFileSync(
      join(root, "build.json"),
      JSON.stringify({ commit: SHA, deployed_at: 1_000, pr: 56 }),
    );
    expect(readBuild(root, () => "other")).toEqual({
      commit: SHA,
      source: "deploy",
      deployed_at: 1_000,
      pr: 56,
    });
  });

  it("falls back to the checkout's HEAD, then to unknown", () => {
    const root = tmp();
    expect(readBuild(root, () => SHA)).toEqual({
      commit: SHA,
      source: "checkout",
      deployed_at: null,
      pr: null,
    });
    writeFileSync(join(root, "build.json"), "not json");
    expect(readBuild(root, () => null)).toEqual({
      commit: null,
      source: "unknown",
      deployed_at: null,
      pr: null,
    });
  });
});

describe("Deployment", () => {
  const info = { commit: SHA, source: "deploy" as const, deployed_at: 1_000, pr: 56 };

  it("counts commits main has past the deployed one, asking GitHub once a minute", async () => {
    const github = new FakeGitHub([], { [COMPARE]: { ahead_by: 3 } });
    const d = new Deployment(info, { repo: "josh/fio", github, startedAt: 2_000 });
    expect(await d.status(10_000)).toEqual({
      repo: "josh/fio",
      ...info,
      started_at: 2_000,
      branch: "main",
      behind: 3,
    });
    await d.status(30_000);
    expect(github.calls).toEqual([`rest ${COMPARE}`]);
    await d.status(80_000);
    expect(github.calls).toHaveLength(2);
  });

  it("says unknown when GitHub cannot compare or the commit is unknown", async () => {
    const github = new FakeGitHub([]);
    expect((await new Deployment(info, { repo: "josh/fio", github }).status()).behind).toBeNull();
    const none = new Deployment(
      { commit: null, source: "unknown", deployed_at: null, pr: null },
      { repo: "josh/fio", github },
    );
    expect((await none.status()).behind).toBeNull();
    expect(github.calls).toEqual([`rest ${COMPARE}`]);
  });

  it("renders one line for the capo", () => {
    const b: Build = {
      repo: "josh/fio",
      ...info,
      deployed_at: Date.UTC(2026, 9, 24, 12, 0),
      started_at: Date.UTC(2026, 9, 24, 12, 1),
      branch: "main",
      behind: 2,
    };
    expect(renderBuild(b)).toBe(
      "Running build of josh/fio: commit abcdef1, deployed 2026-10-24T12:00, from josh/fio#56, started 2026-10-24T12:01; main is 2 commits ahead.",
    );
    expect(renderBuild({ ...b, source: "checkout", deployed_at: null, pr: null, behind: 0 })).toBe(
      "Running build of josh/fio: commit abcdef1, run from a checkout, started 2026-10-24T12:01; main has no newer commits.",
    );
    expect(renderBuild({ ...b, commit: null, source: "unknown" })).toBe(
      "Running build of josh/fio: commit unknown, started 2026-10-24T12:01.",
    );
  });
});

describe("the build in the app", () => {
  function setup(provider = new FakeProvider([[text("ok"), done()]])) {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    const github = new FakeGitHub([], { [COMPARE]: { ahead_by: 1 } });
    Object.assign(github, {
      identity: async () => ({ login: "josh", scopes: ["repo", "read:org"] }),
    });
    const repos = new RepoList(store.db, ["josh/fio"]);
    const app = createApp(store, {
      token: "",
      capo: provider,
      providers: [],
      github,
      dashboard: new DashboardCache(github, () => repos.list()),
      repos,
      jobs,
      watch: new Watch(store.db, jobs, "josh"),
      actions: new ActionStore(store.db),
      records: new RecordStore(store.db),
      summarizeEvery: 0,
      build: new Deployment(
        { commit: SHA, source: "deploy", deployed_at: 1_000, pr: 56 },
        { repo: "josh/fio", github, startedAt: 2_000 },
      ),
    });
    return { app, provider };
  }

  it("returns build metadata alongside connector identity from /api/status", async () => {
    const { app } = setup();
    const status = Status.parse(await (await app.request("/api/status")).json());
    expect(status.github).toEqual({
      configured: true,
      login: "josh",
      scopes: ["repo", "read:org"],
      error: null,
    });
    expect(status.build).toMatchObject({ commit: SHA, pr: 56, started_at: 2_000, behind: 1 });
  });

  it("puts it in the capo's system prompt", async () => {
    const { app, provider } = setup();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "what is deployed?" }),
    });
    await res.text();
    expect(provider.requests[0]?.system).toContain(
      "Running build of josh/fio: commit abcdef1, deployed",
    );
    expect(provider.requests[0]?.system).toContain("main is 1 commit ahead.");
  });
});

describe("the Environment panel", () => {
  const status = (build: Build | null): Status => ({
    capo: { provider: "fake", model: "fake-1", tools: true },
    providers: [],
    repos: ["josh/fio"],
    messages: 0,
    context_tokens: 0,
    context_budget: 60_000,
    summarized: 0,
    turn: null,
    records: 0,
    github: { configured: true, login: "josh" },
    pause: null,
    build,
  });
  const build: Build = {
    repo: "josh/fio",
    commit: SHA,
    source: "deploy",
    deployed_at: Date.now() - 5 * 60_000,
    pr: 56,
    started_at: Date.now() - 4 * 60_000,
    branch: "main",
    behind: 2,
  };

  it("shows the commit, deploy and start times, the PR, and how far main is ahead", () => {
    const html = renderToStaticMarkup(<EnvironmentPanels status={status(build)} />);
    expect(html).toContain(`href="https://github.com/josh/fio/commit/${SHA}"`);
    expect(html).toContain(">abcdef1</a>");
    expect(html).toContain("5 min ago");
    expect(html).toContain('href="https://github.com/josh/fio/pull/56"');
    expect(html).toContain("4 min ago");
    expect(html).toContain("2 commits ahead");
  });

  it("says when the commit is unknown or main has not moved", () => {
    const unknown = renderToStaticMarkup(
      <EnvironmentPanels
        status={status({
          ...build,
          commit: null,
          source: "unknown",
          deployed_at: null,
          pr: null,
          behind: null,
        })}
      />,
    );
    expect(unknown).toMatch(/Commit<\/dt><dd[^>]*>unknown/);
    const current = renderToStaticMarkup(
      <EnvironmentPanels status={status({ ...build, behind: 0 })} />,
    );
    expect(current).toContain("up to date");
  });
});

describe("deploy on merge carries the PR", () => {
  it("queues the PR number and hands it to deploy.sh", async () => {
    const store = new Store(":memory:");
    const jobs = new JobStore(store.db);
    const github = new FakeGitHub([], {
      "/repos/joshrotenberg/fio/compare/a...main": {
        ahead_by: 1,
        commits: [{ sha: "b", commit: { message: "feat: x (#56)", committer: { date: null } } }],
      },
    });
    const deployer = new Deployer(jobs, deployConfig({ FIO_DEPLOY_SPRITE: "fio" }), {
      github,
      deployed: () => "a",
    });
    const job = await deployer.tick();
    expect(job?.input).toMatchObject({ pr: 56, prs: [56] });

    const seen: (string | undefined)[] = [];
    const exec: Exec = async (cmd, _args, o) => {
      if (cmd === "scripts/deploy.sh") seen.push(o.env.FIO_DEPLOY_PR);
      return { code: 0, lines: ["abcdef123456"] };
    };
    const ctx = {
      repoPath: () => "/wt/fio",
      env: {},
      emit: () => {},
      signal: new AbortController().signal,
    } as unknown as KindContext;
    const report = await deployKind({ exec }).run({ sprite: "fio", pr: 56, prs: [55, 56] }, ctx);
    expect(report.done).toContain("Shipped joshrotenberg/fio#55, joshrotenberg/fio#56.");
    await deployKind({ exec }).run({ sprite: "fio" }, ctx);
    expect(seen).toEqual(["56", undefined]);
  });
});
