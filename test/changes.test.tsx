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

afterEach(() => vi.restoreAllMocks());

describe("change references", () => {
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
    const { store, graphql, cache } = build();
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
