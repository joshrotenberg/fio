import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesPanel } from "../src/client/components/Panels.tsx";
import { ChangeStore, ChangesCache } from "../src/server/changes.ts";
import { Store } from "../src/server/db.ts";
import { GitHubApi } from "../src/server/github.ts";
import { Changes } from "../src/shared/changes.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { FakeGitHub } from "./fakes.ts";

function build() {
  const db = new Store(":memory:");
  const store = new ChangeStore(db.db);
  const gh = new FakeGitHub();
  const graphql = vi.spyOn(gh, "graphql");
  const cache = new ChangesCache(store, gh);
  return { db, store, gh, graphql, cache };
}

const pullNode = (state = "OPEN", isDraft = false, checks: string | null = "SUCCESS") => ({
  __typename: "PullRequest",
  title: "feat: changes panel",
  url: "https://github.com/josh/fio/pull/5",
  state,
  isDraft,
  updatedAt: "2026-10-23T10:00:00Z",
  commits: { nodes: [{ commit: { statusCheckRollup: checks ? { state: checks } : null } }] },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("change references", () => {
  it("rejects PR numbers outside GraphQL Int without capturing a truncated prefix", () => {
    const { store } = build();
    for (const ref of [
      "0",
      "2147483648",
      "9999999999",
      "10000000000",
      "100000000000000000000000",
      "9".repeat(400),
    ]) {
      store.track("josh/fio", "pull", ref, "human");
      store.capture(`josh/fio#${ref} https://github.com/josh/fio/pull/${ref}/files`);
      store.report("josh/fio", JobResult.parse({ artifacts: { prs: [`#${ref}`] } }));
    }
    store.message({
      parts: [
        { type: "tool_call", id: "p", name: "get_pull", input: { repo: "josh/fio", number: 1e23 } },
      ],
    });
    expect(store.list()).toEqual([]);
    expect(store.revision).toBe(0);
    store.capture("josh/fio#1 https://github.com/josh/fio/pull/2147483647");
    expect(store.list().map((c) => c.number)).toEqual([1, 2147483647]);
  });

  it("removes legacy oversized references on startup so valid references refresh", async () => {
    const { db, store } = build();
    store.capture("josh/fio#5 josh/fio@abcdef1");
    const insert = db.db.prepare(
      `INSERT INTO changes (repo, kind, ref, number, title, url, state, checks, created_by)
       VALUES ('josh/fio', 'pull', ?, ?, 'invalid', 'invalid', 'unknown', 'none', 'human')`,
    );
    for (const ref of ["2147483648", "100000000000000000000000", "9".repeat(400)]) {
      insert.run(ref, Number(ref));
    }
    const reopened = new ChangeStore(db.db);
    expect(reopened.list()).toHaveLength(2);
    const fetch = vi.fn().mockImplementation(async (_url, init) => {
      const { query } = JSON.parse(init.body);
      expect(query).toContain("issueOrPullRequest(number: 5)");
      expect(query).not.toMatch(/2147483648|e\+|Infinity/);
      return Response.json({
        data: {
          r0: {
            item: {
              __typename: "Commit",
              messageHeadline: "fix: cache",
              url: "https://github.com/josh/fio/commit/abcdef1",
              committedDate: "2026-10-23T10:00:00Z",
              statusCheckRollup: null,
            },
          },
          r1: { item: pullNode() },
        },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const cache = new ChangesCache(reopened, new GitHubApi("test-token"));
    expect((await cache.get()).error).toBeNull();
    expect(
      reopened
        .list()
        .map((c) => c.state)
        .sort(),
    ).toEqual(["committed", "open"]);
    expect((await cache.get(true)).error).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("persists unique references with their origin across reopening the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-changes-"));
    try {
      const path = join(dir, "fio.db");
      const db = new Store(path);
      const changes = new ChangeStore(db.db);
      changes.capture("Look at [PR](https://github.com/Josh/fio/pull/5/files) and josh/fio#5.");
      changes.capture("https://github.com/josh/fio/issues/6 is an issue.");
      changes.capture("Commit: josh/fio@abcdef1");
      changes.report(
        "josh/fio",
        JobResult.parse({ artifacts: { prs: ["#5"], commits: ["abcdef1234567890"] } }),
      );
      changes.capture("josh/fio#5");
      expect(changes.list()).toHaveLength(2);
      expect(changes.list().every((c) => c.created_by === "fio")).toBe(true);
      db.close();
      const reopened = new Store(path);
      expect(new ChangeStore(reopened.db).list()).toHaveLength(2);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures PR tool calls without importing every PR in a dashboard tool result", () => {
    const { store } = build();
    store.message({
      parts: [
        { type: "tool_call", id: "p", name: "get_pull", input: { repo: "josh/fio", number: 5 } },
        {
          type: "tool_result",
          call_id: "d",
          name: "repo_dashboard",
          content: "https://github.com/josh/fio/pull/99",
          is_error: false,
        },
      ],
    });
    expect(store.list().map((c) => c.number)).toEqual([5]);
  });
});

describe("changes refresh", () => {
  it.each([
    ["OPEN", true, "PENDING", "draft", "pending"],
    ["OPEN", false, "SUCCESS", "open", "success"],
    ["OPEN", false, "FAILURE", "open", "failure"],
    ["OPEN", false, "ERROR", "open", "failure"],
    ["MERGED", true, "SUCCESS", "merged", "success"],
    ["CLOSED", true, null, "closed", "none"],
  ])(
    "maps %s, draft=%s, checks=%s",
    async (state, draft, checks, expectedState, expectedChecks) => {
      const { store, graphql, cache } = build();
      store.capture("josh/fio#5");
      graphql.mockResolvedValue({
        r0: { item: pullNode(state as string, draft as boolean, checks) },
      });
      const result = Changes.parse(await cache.get());
      expect(result.error).toBeNull();
      expect(result.changes[0]).toMatchObject({
        title: "feat: changes panel",
        state: expectedState,
        checks: expectedChecks,
        url: "https://github.com/josh/fio/pull/5",
        updated_at: "2026-10-23T10:00:00Z",
      });
      expect(graphql.mock.calls[0]?.[0]).toContain("issueOrPullRequest(number: 5)");
    },
  );

  it("refreshes commits and excludes shorthand references that resolve to issues", async () => {
    const { db, store, graphql, cache } = build();
    store.capture("josh/fio#5 and https://github.com/josh/fio/commit/abcdef1");
    graphql.mockImplementation(async <T,>() => {
      const data = Object.fromEntries(
        store.list().map((c, i) => [
          `r${i}`,
          {
            item:
              c.kind === "pull"
                ? { __typename: "Issue" }
                : {
                    __typename: "Commit",
                    messageHeadline: "fix: cache",
                    url: "https://github.com/josh/fio/commit/abcdef1234567890",
                    committedDate: "2026-10-23T10:00:00Z",
                    statusCheckRollup: { state: "EXPECTED" },
                  },
          },
        ]),
      );
      return data as T;
    });
    const result = await cache.get();
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      kind: "commit",
      state: "committed",
      title: "fix: cache",
      checks: "pending",
    });
    expect(graphql.mock.calls[0]?.[0]).toContain('object(expression: "abcdef1")');
    const revision = store.revision;
    const reopened = new ChangeStore(db.db);
    reopened.capture("josh/fio#5", "fio");
    store.capture("josh/fio#5", "fio");
    expect(store.revision).toBe(revision);
    expect(reopened.list()).toHaveLength(1);
    await cache.get();
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("shares concurrent refreshes, honors the TTL, and refreshes newly mentioned PRs", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const { store, graphql, cache } = build();
    store.capture("josh/fio#5");
    graphql.mockResolvedValue({ r0: { item: pullNode() }, r1: { item: pullNode() } });
    await Promise.all([cache.get(), cache.get()]);
    await cache.get();
    expect(graphql).toHaveBeenCalledTimes(1);
    store.capture("josh/fio#6");
    await cache.get();
    expect(graphql).toHaveBeenCalledTimes(2);
    await cache.get(true);
    expect(graphql).toHaveBeenCalledTimes(3);
    vi.spyOn(Date, "now").mockReturnValue(61_001);
    await cache.get();
    expect(graphql).toHaveBeenCalledTimes(4);
  });

  it("keeps stored state on GitHub errors or inaccessible references and recovers", async () => {
    const { store, graphql, cache } = build();
    store.capture("josh/fio#5");
    graphql.mockResolvedValue({ r0: { item: pullNode() } });
    const initial = await cache.get();
    graphql.mockRejectedValue(new Error("GitHub 503"));
    const failed = await cache.get(true);
    expect(failed.error).toBe("GitHub 503");
    expect(failed.changes).toEqual(initial.changes);
    graphql.mockResolvedValue({ r0: null });
    expect((await cache.get(true)).changes).toEqual(initial.changes);
    graphql.mockResolvedValue({ r0: { item: pullNode("MERGED") } });
    expect((await cache.get(true)).changes[0]?.state).toBe("merged");
  });

  it("refreshes valid references despite missing PRs and repositories, then retries missing ones", async () => {
    const { store } = build();
    store.capture("josh/fio#5 josh/fio#999999 owner/name@abcdef1");
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        data: { r0: { item: pullNode() }, r1: { item: null }, r2: null },
        errors: [
          { type: "NOT_FOUND", path: ["r1", "item"], message: "Missing PR" },
          { type: "NOT_FOUND", path: ["r2"], message: "Missing repository" },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const cache = new ChangesCache(store, new GitHubApi("test-token"));
    const result = await cache.get();
    expect(result.error).toBeNull();
    expect(result.changes.find((c) => c.ref === "5")?.state).toBe("open");
    expect(result.changes.filter((c) => c.state === "unknown")).toHaveLength(2);
    await cache.get();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockImplementation(async () =>
      Response.json({
        data: Object.fromEntries(
          store
            .list()
            .map((c, i) => [
              `r${i}`,
              c.ref === "5" ? { item: pullNode("MERGED") } : { item: null },
            ]),
        ),
        errors: [{ type: "NOT_FOUND", path: ["r1", "item"], message: "Still missing" }],
      }),
    );
    for (let attempt = 0; attempt < 4; attempt++) {
      const missing = await cache.get(true);
      expect(missing.error).toBeNull();
      expect(missing.changes.filter((c) => c.state === "unknown")).toHaveLength(2);
      expect(missing.changes.find((c) => c.ref === "5")?.state).toBe("merged");
    }
    // Aliases are rebuilt in stored order on every refresh.
    fetch.mockImplementation(async () =>
      Response.json({
        data: Object.fromEntries(
          store.list().map((c, i) => [
            `r${i}`,
            {
              item:
                c.kind === "pull"
                  ? pullNode("MERGED")
                  : {
                      __typename: "Commit",
                      messageHeadline: "fix: recovered",
                      url: c.url,
                      committedDate: "2026-10-23T10:00:00Z",
                      statusCheckRollup: null,
                    },
            },
          ]),
        ),
      }),
    );
    const recovered = await cache.get(true);
    expect(recovered.error).toBeNull();
    expect(recovered.changes.some((c) => c.state === "unknown")).toBe(false);
  });

  it("keeps GraphQL errors strict unless all are scoped NOT_FOUND errors and data exists", async () => {
    const api = new GitHubApi("test-token");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const missing = { message: "Missing PR", type: "NOT_FOUND", path: ["r0", "item"] };
    fetch.mockImplementation(async () => Response.json({ data: { r0: null }, errors: [missing] }));
    await expect(api.graphql("query {} ")).rejects.toThrow("Missing PR");
    await expect(api.graphql("query {}", {}, { allowNotFound: true })).resolves.toEqual({
      r0: null,
    });
    for (const errors of [
      [missing, { message: "Rate limited", type: "RATE_LIMITED" }],
      [{ message: "Unscoped error", type: "NOT_FOUND" }],
    ]) {
      fetch.mockResolvedValue(Response.json({ data: { r0: null }, errors }));
      await expect(api.graphql("query {}", {}, { allowNotFound: true })).rejects.toThrow();
    }
    fetch.mockResolvedValue(Response.json({ errors: [missing] }));
    await expect(api.graphql("query {}", {}, { allowNotFound: true })).rejects.toThrow("no data");
  });

  it("serves unrefreshed references when GitHub is not configured", async () => {
    const { store } = build();
    store.capture("josh/fio#5");
    const result = await new ChangesCache(store, new GitHubApi("")).get();
    expect(result.error).toBe("GitHub token not configured");
    expect(result.changes[0]).toMatchObject({ state: "unknown", updated_at: null });
  });

  it("bounds GraphQL batches", async () => {
    const { store, graphql, cache } = build();
    for (let n = 1; n <= 51; n++) store.track("josh/fio", "pull", String(n), "human");
    graphql.mockResolvedValue({});
    await cache.get();
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[0]?.[0]).toContain("r49:");
    expect(graphql.mock.calls[0]?.[0]).not.toContain("r50:");
  });
});

describe("changes panel", () => {
  it("shows missing references as a muted count without a refresh warning", async () => {
    const { store, graphql, cache } = build();
    store.capture("owner/name#123 owner/name@abcdef1");
    graphql.mockResolvedValue({ r0: null, r1: { item: null } });
    const markup = renderToStaticMarkup(<ChangesPanel view={await cache.get()} />);
    expect(markup).toContain("Unresolved references · 2");
    expect(markup).toContain("Retried on refresh");
    expect(markup).not.toContain("Refresh unavailable");
    expect(markup).not.toContain("Awaiting GitHub");
    expect(store.list()).toHaveLength(2);
  });

  it("renders status groups, links, accessible checks, and stale and empty states", () => {
    const { store } = build();
    store.capture("josh/fio#5");
    const c = store.list()[0];
    if (!c) throw new Error("missing reference");
    const markup = renderToStaticMarkup(
      <ChangesPanel
        view={{
          changes: [
            { ...c, state: "draft", checks: "failure" },
            { ...c, ref: "6", number: 6, state: "merged", checks: "success" },
          ],
          fetched_at: Date.now(),
          error: "GitHub 503",
        }}
      />,
    );
    expect(markup).toContain("Draft");
    expect(markup).toContain("Merged");
    expect(markup).toContain('href="https://github.com/josh/fio/pull/5"');
    expect(markup).toContain('aria-label="checks failed"');
    expect(markup).toContain("checks passed");
    expect(markup).toContain("josh/fio#5");
    expect(markup).toContain("GitHub 503");
    expect(
      renderToStaticMarkup(
        <ChangesPanel view={{ changes: [], fetched_at: Date.now(), error: null }} />,
      ),
    ).toContain("No changes referenced yet");
  });
});
