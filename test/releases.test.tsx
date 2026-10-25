import { DatabaseSync } from "node:sqlite";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Home } from "../src/client/components/Home.tsx";
import { ChangesPanel, Repos } from "../src/client/components/Panels.tsx";
import { WatchPanel } from "../src/client/components/WatchPanel.tsx";
import { ActionStore } from "../src/server/actions.ts";
import { ChangeStore, ChangesCache } from "../src/server/changes.ts";
import { decide } from "../src/server/decide.ts";
import { JobStore } from "../src/server/jobs.ts";
import { profileFor } from "../src/server/profiles.ts";
import { renderDashboard, workPrompt } from "../src/server/prompts.ts";
import { Publications } from "../src/server/publications.ts";
import { classifyRelease, enrichRelease, releaseOverrides } from "../src/server/releases.ts";
import { plan, Watch } from "../src/server/watch.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { parseRelease, releaseTool, requiredBump } from "../src/shared/releases.ts";
import type { Dashboard, PullSummary } from "../src/shared/schema.ts";
import { FakeGitHub, pull, repo } from "./fakes.ts";

// The example from joshrotenberg/fio#82, including release-plz's HTML wrapper.
const body = `## 🤖 New release
* \`adrs-core\`: 0.12.1 -> 0.12.2 (✓ API compatible changes)
* \`adrs\`: 0.12.1 -> 0.12.2
<details><summary><i><b>Changelog</b></i></summary><p>
## \`adrs-core\`
<blockquote>
## [0.12.2] - 2026-10-24
### Bug Fixes
- Run ADR014 with the detected format (#396)
</blockquote></p></details>
---
This PR was generated with [release-plz](https://github.com/release-plz/release-plz/).`;
const releasePull = (extra: Partial<PullSummary> = {}) =>
  classifyRelease(
    pull(400, {
      title: "chore: release v0.12.2",
      branch: "release-plz-2026-10-24T22-47-58Z",
      body,
      base_sha: "base",
      ...extra,
    }),
  );
const dash = (pulls: PullSummary[], privateRepo = true): Dashboard => ({
  repos: [repo("fio", { pulls, private: privateRepo })],
  fetched_at: 1,
  error: null,
});
const options = {
  me: "josh",
  activeJobs: () => 0,
  failedAttempts: () => 0,
  reviewOf: () => undefined,
  checkOf: () => undefined,
  harnesses: ["codex" as const],
};
const passed = () => ({
  result: "pass",
  summary: "RELEASE: pass\nVersions and changelog match. CI and semver passed.",
});
const claim = {
  place: "local" as const,
  kinds: ["codex", "claude-code"],
  credentials: ["gh", "codex", "claude"],
  repos: ["josh/fio"],
  max_jobs: 1,
  running: 0,
  cpus: 1,
  free_mb: 1,
  wait_ms: 0,
};
function setup(p = releasePull()) {
  const db = new DatabaseSync(":memory:");
  const jobs = new JobStore(db);
  const state = dash([p]);
  const gh = new FakeGitHub(state.repos);
  const actions = new ActionStore(db);
  const afterMerge = vi.fn();
  const watch = new Watch(db, jobs, "josh", { github: gh, actions, afterMerge });
  return { db, jobs, state, gh, watch, actions, afterMerge };
}
async function checkRelease(s: ReturnType<typeof setup>, done = passed().summary) {
  const work = (await s.watch.tick(s.state)).find((w) => w.action === "check_release");
  expect(work?.job_id).toBeTruthy();
  s.jobs.claim("mac", claim);
  s.jobs.finish(work?.job_id ?? "", { result: JobResult.parse({ done }) });
  return work;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("release classification and metadata", () => {
  it.each(["release-plz-2026-10-24", "release-please--branches--main", "changeset-release/main"])(
    "detects %s",
    (branch) => {
      expect(releaseTool({ branch, body: "" })).toBeTruthy();
    },
  );
  it("detects generated bodies, preserves ordinary release-bearing work, and supports overrides", () => {
    expect(releaseTool({ branch: "other", body })).toBe("release-plz");
    expect(
      releaseTool({ branch: "feat/change", body: "BREAKING CHANGE: publishes a new release" }),
    ).toBeNull();
    const overrides = releaseOverrides('{"josh/fio":{"branches":["ship/"]},"josh/other":false}');
    expect(classifyRelease(pull(1, { branch: "ship/main" }), overrides["josh/fio"]).kind).toBe(
      "release",
    );
    expect(classifyRelease(releasePull(), overrides["josh/other"]).kind).toBe("pull");
    expect(() => releaseOverrides('{"josh/fio":{"branches":[""]}}')).toThrow();
  });
  it("parses per-crate transitions and changelog from the actual release-plz template", () => {
    const release = parseRelease({ title: "chore: release v0.12.2", body }, "release-plz");
    expect(release.versions).toEqual([
      { package: "adrs-core", from: "0.12.1", to: "0.12.2" },
      { package: "adrs", from: "0.12.1", to: "0.12.2" },
    ]);
    expect(release.changelog).toContain("Run ADR014");
    expect(release.changelog).not.toContain("<blockquote>");
    expect(release.changelog).not.toContain("was generated");
    expect(release.ships).toEqual([396]);
    expect(
      parseRelease(
        { title: "chore: release", body: "| @scope/pkg | 1.2.3 |\nRelease notes\nFix a bug" },
        "changesets",
      ).versions,
    ).toEqual([{ package: "@scope/pkg", from: null, to: "1.2.3" }]);
  });
  it.each([
    ["0.12.1", "feat!: new API", "0.13.0"],
    ["1.2.3", "fix: something\nBREAKING CHANGE: new API", "2.0.0"],
    ["1.2.3", "feat: feature", "1.3.0"],
    ["0.12.1", "fix: bug", "0.12.2"],
  ])("calculates %s with %s", (from, messages, expected) => {
    expect(requiredBump(from, messages)).toBe(expected);
  });
  it("reads CI, semver, tags and associated merged PRs and reports incomplete data", async () => {
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/pulls/400/files": [],
      "/repos/josh/fio/tags": [{ name: "v0.12.1" }],
      "/repos/josh/fio/commits/sha400/check-runs": {
        total_count: 1,
        check_runs: [
          {
            name: "semver-checks",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/check",
          },
        ],
      },
      "/repos/josh/fio/commits/sha400/status": {
        statuses: [{ context: "CI", state: "success", target_url: "https://github.com/ci" }],
      },
      "/repos/josh/fio/compare/v0.12.1...base": { total_commits: 1, commits: [{ sha: "abc" }] },
    });
    vi.spyOn(gh, "graphql").mockResolvedValue({
      repository: {
        c0: {
          associatedPullRequests: {
            nodes: [
              { number: 396, merged: true },
              { number: 397, merged: false },
            ],
          },
        },
      },
    });
    const enriched = await enrichRelease(gh, "josh/fio", "main", releasePull());
    expect(enriched.release).toMatchObject({
      error: null,
      ships: [396],
      checks: [
        { name: "semver-checks", state: "success" },
        { name: "CI", state: "success" },
      ],
    });
    const failed = await enrichRelease(new FakeGitHub(), "josh/fio", "main", releasePull());
    expect(failed.release?.error).toContain("404");
    expect(failed.release?.versions).toHaveLength(2);
    const prompt = renderDashboard(dash([enriched]));
    expect(prompt).toContain("kind: release");
    expect(prompt).toContain("adrs: 0.12.1 -> 0.12.2");
  });
  it("derives all packages and previous versions from Changesets manifest diffs", async () => {
    const p = classifyRelease(
      pull(20, {
        branch: "changeset-release/main",
        title: "Version Packages",
        body: "Release notes\nFix bugs",
        base_sha: "base",
      }),
    );
    const manifest = (name: string) => ({
      encoding: "base64",
      content: Buffer.from(JSON.stringify({ name, version: "1.2.4" })).toString("base64"),
    });
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/pulls/20/files": ["a", "b"].map((name) => ({
        filename: `packages/${name}/package.json`,
        patch: '-  "version": "1.2.3",\n+  "version": "1.2.4",',
      })),
      "/repos/josh/fio/tags": [{ name: "@scope/a@1.2.3" }, { name: "@scope/b@1.2.3" }],
      "/repos/josh/fio/commits/sha20/check-runs": { total_count: 0, check_runs: [] },
      "/repos/josh/fio/commits/sha20/status": { statuses: [] },
      "/repos/josh/fio/contents/packages/a/package.json": manifest("@scope/a"),
      "/repos/josh/fio/contents/packages/b/package.json": manifest("@scope/b"),
      "/repos/josh/fio/compare/%40scope%2Fa%401.2.3...base": { total_commits: 0, commits: [] },
      "/repos/josh/fio/compare/%40scope%2Fb%401.2.3...base": { total_commits: 0, commits: [] },
    });
    const enriched = await enrichRelease(gh, "josh/fio", "main", p);
    expect(enriched.release?.error).toBeNull();
    expect(enriched.release?.versions).toEqual([
      { package: "@scope/a", from: "1.2.3", to: "1.2.4" },
      { package: "@scope/b", from: "1.2.3", to: "1.2.4" },
    ]);
    expect(p.release?.versions).toEqual([]);
  });
  it("resolves release-please's title version through a Cargo manifest", async () => {
    const p = classifyRelease(
      pull(20, {
        title: "chore(main): release 1.2.4",
        branch: "release-please--branches--main",
        base_sha: "base",
      }),
    );
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/pulls/20/files": [
        { filename: "Cargo.toml", patch: '-version = "1.2.3"\n+version = "1.2.4"' },
      ],
      "/repos/josh/fio/tags": [{ name: "v1.2.3" }],
      "/repos/josh/fio/commits/sha20/check-runs": { total_count: 0, check_runs: [] },
      "/repos/josh/fio/commits/sha20/status": { statuses: [] },
      "/repos/josh/fio/contents/Cargo.toml": {
        encoding: "base64",
        content: Buffer.from('[package]\nname = "fio-crate"\nversion = "1.2.4"').toString("base64"),
      },
      "/repos/josh/fio/compare/v1.2.3...base": { total_commits: 0, commits: [] },
    });
    const enriched = await enrichRelease(gh, "josh/fio", "main", p);
    expect(enriched.release?.error).toBeNull();
    expect(enriched.release?.versions).toEqual([
      { package: "fio-crate", from: "1.2.3", to: "1.2.4" },
    ]);
  });
  it("reports truncated comparisons instead of claiming complete shipped-PR coverage", async () => {
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/pulls/400/files": [],
      "/repos/josh/fio/tags": [{ name: "v0.12.1" }],
      "/repos/josh/fio/commits/sha400/check-runs": { total_count: 0, check_runs: [] },
      "/repos/josh/fio/commits/sha400/status": { statuses: [] },
      "/repos/josh/fio/compare/v0.12.1...base": { total_commits: 300, commits: [] },
    });
    expect((await enrichRelease(gh, "josh/fio", "main", releasePull())).release?.error).toBe(
      "commit comparison truncated",
    );
  });
});

describe("release watch lifecycle", () => {
  it.each([true, false])(
    "checks releases cheaply and always asks to merge (private=%s)",
    (privateRepo) => {
      const d = dash([releasePull()], privateRepo);
      expect(plan(d, options)[0]).toMatchObject({
        action: "check_release",
        decision: { verdict: "act" },
      });
      expect(plan(d, { ...options, releaseCheckOf: passed })[0]).toMatchObject({
        action: "merge_pr",
        decision: { verdict: "ask", rule: "release-confirm" },
      });
      expect(profileFor("check_release")).toEqual({ tier: "cheap", effort: "low" });
    },
  );
  it("preserves the ordinary release-bearing rule and blocked labels", () => {
    expect(plan(dash([pull(397, { body: "BREAKING CHANGE: new API" })]), options)[0]).toMatchObject(
      { action: "review_pr", decision: { rule: "release", verdict: "ask" } },
    );
    expect(plan(dash([releasePull({ labels: ["blocked"] })]), options)[0]?.decision.verdict).toBe(
      "skip",
    );
    expect(
      decide("resolve_conflicts", {
        me: "josh",
        repo: repo("fio"),
        pull: releasePull(),
        active_jobs: 0,
        failed_attempts: 0,
      }).rule,
    ).toBe("release-regenerate");
  });
  it("never queues conflict fixes or code reviews, and failed release checks need regeneration", () => {
    expect(plan(dash([releasePull({ mergeable: "conflicting" })]), options)[0]).toMatchObject({
      action: "regenerate_release",
      decision: { verdict: "skip" },
    });
    expect(
      plan(dash([releasePull({ checks: "failure" })]), { ...options, releaseCheckOf: passed })[0]
        ?.action,
    ).toBe("regenerate_release");
    expect(
      plan(dash([releasePull()]), {
        ...options,
        releaseCheckOf: () => ({ result: "fail", summary: "wrong bump" }),
      })[0]?.action,
    ).toBe("regenerate_release");
    expect(plan(dash([releasePull({ checks: "pending" })]), options)).toEqual([]);
  });
  it("records head and base checks, then merges only after explicit confirmation", async () => {
    const s = setup();
    const check = await checkRelease(s);
    expect(s.jobs.get(check?.job_id ?? "")?.input).toMatchObject({
      profile: { tier: "cheap", effort: "low" },
      action: "check_release",
    });
    expect(s.watch.releaseCheckOf("josh/fio", 400, "sha400", "base")?.result).toBe("pass");
    expect(s.watch.reviewOf("josh/fio", 400, "sha400")).toBeUndefined();
    const [merge] = await s.watch.tick(s.state);
    expect(merge).toMatchObject({
      action: "merge_pr",
      status: "proposed",
      release_check: passed().summary,
    });
    expect(s.gh.requests).toEqual([]);
    expect((await s.watch.approve(merge?.id ?? ""))?.status).toBe("done");
    expect(s.gh.requests.find((r) => r.method === "PUT")?.body).toMatchObject({ sha: "sha400" });
    expect(s.afterMerge).toHaveBeenCalledOnce();
  });
  it("marks a checked draft ready without code review, then asks to merge", async () => {
    const s = setup(releasePull({ draft: true }));
    await checkRelease(s);
    const [ready] = await s.watch.tick(s.state);
    expect(ready).toMatchObject({ action: "ready_pr", status: "done" });
    expect(s.gh.requests.some((r) => r.method === "PUT")).toBe(false);
    const p = s.state.repos[0]?.pulls[0];
    if (p) p.draft = false;
    expect((await s.watch.tick(s.state))[0]).toMatchObject({
      action: "merge_pr",
      status: "proposed",
    });
  });
  it("shows pending work and the breaking bump and refuses to merge ahead of it", async () => {
    const s = setup();
    await checkRelease(s);
    s.state.repos[0]?.pulls.push(
      pull(397, { title: "feat!: change format", review: "approved" }),
      pull(399, { title: "fix: bug", review: "approved" }),
    );
    const merge = (await s.watch.tick(s.state)).find((w) => w.number === 400);
    expect(merge?.release?.pending.map((p) => p.number)).toEqual([397, 399]);
    expect(merge?.release?.pending[0]?.versions).toContain("adrs 0.13.0");
    expect((await s.watch.approve(merge?.id ?? ""))?.status).toBe("failed");
    expect(s.gh.requests.some((r) => r.method === "PUT")).toBe(false);
  });
  it.each(["head", "base", "pending", "closed"])(
    "refuses stale confirmation after %s changes",
    async (change) => {
      const s = setup();
      await checkRelease(s);
      const [merge] = await s.watch.tick(s.state);
      const p = s.state.repos[0]?.pulls[0];
      if (!p) throw new Error("missing release");
      if (change === "head") p.head_sha = "new-head";
      if (change === "base" && p.release) p.release.base_sha = "new-base";
      if (change === "pending") s.state.repos[0]?.pulls.push(pull(397, { review: "approved" }));
      if (change === "closed" && s.state.repos[0]) s.state.repos[0].pulls = [];
      expect((await s.watch.approve(merge?.id ?? ""))?.status).toBe("failed");
      expect(s.gh.requests.some((r) => r.method === "PUT")).toBe(false);
    },
  );
  it("retires moved and superseded proposals and checks the new head", async () => {
    const s = setup();
    await checkRelease(s);
    const [merge] = await s.watch.tick(s.state);
    const successor = releasePull({
      number: 401,
      head_sha: "next",
      updated_at: "2026-10-25T10:00:00Z",
    });
    s.state.repos[0]?.pulls.push(successor);
    const next = await s.watch.tick(s.state);
    expect(s.watch.get(merge?.id ?? "")?.status).toBe("stale");
    expect(s.watch.proposals().some((w) => w.number === 400)).toBe(false);
    expect(next.some((w) => w.number === 401 && w.action === "check_release")).toBe(true);
    expect((await s.watch.approve(merge?.id ?? ""))?.status).toBe("stale");
  });
  it("fails closed on missing verdicts and checks again when the base moves", async () => {
    const s = setup();
    await checkRelease(s, "Looks fine");
    expect(s.watch.releaseCheckOf("josh/fio", 400, "sha400", "base")?.result).toBe("fail");
    expect(s.watch.preview(s.state)[0]?.action).toBe("regenerate_release");
    const p = s.state.repos[0]?.pulls[0];
    if (p?.release) p.release.base_sha = "new-base";
    expect(s.watch.preview(s.state)[0]?.action).toBe("check_release");
    expect(
      workPrompt({
        repo: "josh/fio",
        number: 400,
        title: "release",
        url: "u",
        action: "check_release",
        reason: "",
        sha: "sha400",
        release: p?.release,
      }),
    ).toContain("Expected base: new-base");
  });
  it("retires the old head's card and keeps dismissal scoped to the release snapshot", async () => {
    const s = setup();
    await checkRelease(s);
    const [merge] = await s.watch.tick(s.state);
    s.watch.dismiss(merge?.id ?? "");
    expect(s.watch.proposals()).toEqual([]);
    const p = s.state.repos[0]?.pulls[0];
    if (!p) throw new Error("missing release");
    p.head_sha = "new-head";
    const [check] = await s.watch.tick(s.state);
    s.jobs.claim("mac", claim);
    s.jobs.finish(check?.job_id ?? "", { result: JobResult.parse({ done: passed().summary }) });
    const [current] = await s.watch.tick(s.state);
    expect(current).toMatchObject({ action: "merge_pr", status: "proposed", sha: "new-head" });
    p.head_sha = "another-head";
    await s.watch.tick(s.state);
    expect(s.watch.get(current?.id ?? "")?.status).toBe("stale");
  });
  it("waits for reviews approved by fio and keeps incomplete metadata from enabling merges", () => {
    const out = plan(dash([releasePull(), pull(397)]), {
      ...options,
      releaseCheckOf: passed,
      reviewOf: (_r, n) =>
        n === 397
          ? {
              repo: "josh/fio",
              number: n,
              sha: "sha397",
              verdict: "approve" as const,
              harness: "codex",
              job_id: "j",
              at: 1,
            }
          : undefined,
    });
    expect(out.find((c) => c.number === 400)?.release?.pending[0]?.number).toBe(397);
    const p = releasePull();
    if (p.release) p.release.error = "offline";
    expect(plan(dash([p]), { ...options, releaseCheckOf: passed })[0]?.action).toBe(
      "regenerate_release",
    );
  });
});

describe("release display and persistence", () => {
  it("keeps release metadata across Changes refreshes, errors and database reopening", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new ChangeStore(db);
    store.capture("josh/fio#400");
    const gh = new FakeGitHub();
    const graphql = vi.spyOn(gh, "graphql").mockResolvedValue({
      r0: {
        item: {
          __typename: "PullRequest",
          title: "chore: release v0.12.2",
          body,
          headRefName: "release-plz-today",
          state: "MERGED",
          url: "https://github.com/josh/fio/pull/400",
          isDraft: false,
          updatedAt: "now",
          commits: { nodes: [] },
        },
      },
    });
    const cache = new ChangesCache(store, gh);
    const result = await cache.get();
    expect(result.changes[0]?.release?.versions).toHaveLength(2);
    expect(new ChangeStore(db).list()[0]?.release).toEqual(result.changes[0]?.release);
    graphql.mockRejectedValue(new Error("offline"));
    expect((await cache.get(true)).changes).toEqual(result.changes);
    expect(renderToStaticMarkup(<ChangesPanel view={result} />)).toContain("Releases · josh/fio");
  });
  it("renders versions, changelog, check evidence and pending PRs on dashboard and confirmation cards", () => {
    const p = releasePull();
    if (!p.release) throw new Error("missing release");
    p.release.checks = [{ name: "semver", state: "success", url: "https://github.com/check" }];
    p.release.pending = [
      { number: 397, title: "feat!: API", breaking: true, versions: ["adrs 0.13.0"] },
    ];
    const d = dash([p]);
    const markup = renderToStaticMarkup(<Repos dashboard={d} />);
    expect(markup).toContain("Releases");
    expect(markup).toContain("0.12.1");
    expect(markup).toContain("0.12.2");
    expect(markup).toContain("Run ADR014");
    expect(markup).toContain("adrs 0.13.0");
    expect(markup).toContain("josh/fio#397");
    const home = renderToStaticMarkup(
      <Home
        status={null}
        dashboard={d}
        changes={null}
        jobs={null}
        watch={null}
        actions={[]}
        lastVisit={0}
        onChange={() => {}}
        onRefresh={() => {}}
        refreshing={false}
        onDiscuss={() => {}}
      />,
    );
    expect(home).toContain("Releases");
    expect(home).toContain("Changelog");
    const card = renderToStaticMarkup(
      <WatchPanel
        view={{
          last: null,
          work: [
            {
              id: "w",
              repo: "josh/fio",
              action: "merge_pr",
              number: 400,
              title: p.title,
              url: p.url,
              verdict: "ask",
              rule: "release",
              reason: "publishes",
              status: "proposed",
              job_id: null,
              error: null,
              updated_at: 1,
              release: p.release,
              release_check: passed().summary,
            },
          ],
        }}
        onChange={() => {}}
      />,
    );
    expect(card).toContain("RELEASE: pass");
    expect(card).toContain("semver: success");
    expect(card).toContain("disabled");
  });
  it("records publication after it appears, persists retries, and never calls a merge a publication", async () => {
    const db = new DatabaseSync(":memory:");
    const gh = new FakeGitHub();
    const note = vi.fn();
    const rest = vi.spyOn(gh, "rest").mockImplementation(async <T,>(path: string): Promise<T> => {
      if (path.endsWith("/pulls/400"))
        return { title: "chore: release v0.12.2", body, head: { ref: "release-plz-today" } } as T;
      throw new Error("GitHub 404");
    });
    const publications = new Publications(db, gh, note);
    await publications.track("josh/fio", 400);
    expect(note).toHaveBeenCalledOnce();
    expect(note.mock.calls[0]?.[0]).toContain("not confirmed yet");
    rest.mockImplementation(async <T,>(path: string): Promise<T> => {
      if (path.endsWith("/tags/v0.12.2"))
        return {
          tag_name: "v0.12.2",
          html_url: "https://github.com/josh/fio/releases/tag/v0.12.2",
          draft: false,
        } as T;
      throw new Error("GitHub 404");
    });
    await new Publications(db, gh, note).refresh();
    expect(note).toHaveBeenCalledTimes(3);
    expect(note.mock.calls[1]?.[0]).toContain(
      "tag v0.12.2: https://github.com/josh/fio/releases/tag/v0.12.2",
    );
    await publications.refresh();
    expect(note).toHaveBeenCalledTimes(3);
  });
});
