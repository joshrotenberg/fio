// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Home } from "../src/client/components/Home.tsx";
import { Linked, RefLink, RefMarkdown, RefProvider } from "../src/client/components/Refs.tsx";
import { RefCache } from "../src/server/refs.ts";
import { parseRefUrl, repoIn, splitRefs } from "../src/shared/refs.ts";
import { Status } from "../src/shared/schema.ts";
import { dashboard, jobs, watch } from "./dashboard-fixtures.ts";
import { FakeGitHub } from "./fakes.ts";

const refs = (text: string, repo?: string) =>
  splitRefs(text, repo).flatMap((s) => (s.ref ? [`${s.ref.repo}#${s.ref.number}`] : []));

describe("splitRefs", () => {
  it("finds owner/repo#N, issue and pull URLs, and #N with a repo", () => {
    expect(
      refs("Fixed josh/fio#12 in https://github.com/josh/parole/pull/7/files, see #3.", "josh/fio"),
    ).toEqual(["josh/fio#12", "josh/parole#7", "josh/fio#3"]);
    const segments = splitRefs("see https://github.com/josh/fio/issues/4#issuecomment-1.");
    expect(segments.map((s) => s.text)).toEqual([
      "see ",
      "https://github.com/josh/fio/issues/4#issuecomment-1",
      ".",
    ]);
    expect(segments[1]?.ref?.url).toBe("https://github.com/josh/fio/issues/4#issuecomment-1");
    const url = "https://github.com/josh/fio/issues/4?issue=1#issuecomment-1";
    expect(splitRefs(`see ${url}.`)[1]?.ref?.url).toBe(url);
  });

  it("links a bare #N only on something with a repo, and leaves code spans alone", () => {
    expect(refs("PR #12")).toEqual([]);
    expect(splitRefs("step #3")).toEqual([{ text: "step #3" }]);
    expect(refs("run `gh pr view josh/fio#12` or #3", "josh/fio")).toEqual(["josh/fio#3"]);
    expect(refs("a&#39;b x/y/z#4 issue#5", "josh/fio")).toEqual([]);
    expect(refs("see docs/x.md#12 and a&#12;", "josh/fio")).toEqual([]);
    expect(splitRefs("no refs here").map((s) => s.text)).toEqual(["no refs here"]);
  });

  it("reads a reference from a URL and a repo from a title", () => {
    expect(parseRefUrl("https://github.com/josh/fio/pull/9")).toMatchObject({
      repo: "josh/fio",
      number: 9,
    });
    expect(parseRefUrl("https://github.com/josh/fio/commit/abc")).toBeUndefined();
    expect(repoIn("implement_issue: josh/fio#12: Add it")).toBe("josh/fio");
    expect(repoIn("Something else")).toBeUndefined();
  });
});

describe("references in Markdown", () => {
  it("links references in text, not in code, and keeps existing links", () => {
    const html = renderToStaticMarkup(
      <RefMarkdown repo="josh/fio">
        {
          "Merged josh/fio#12 and #3. `josh/fio#4` stays code, and [the PR](https://github.com/josh/fio/pull/5) stays one link."
        }
      </RefMarkdown>,
    );
    expect(html).toContain('href="https://github.com/josh/fio/issues/12"');
    expect(html).toContain('href="https://github.com/josh/fio/issues/3"');
    expect(html).toContain("<code>josh/fio#4</code>");
    expect(html.match(/<a /g)).toHaveLength(3);
    expect(html).toContain('href="https://github.com/josh/fio/pull/5" target="_blank"');
  });
});

describe("RefLink hover", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;

  it("shows an open PR's title from the dashboard without a request", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const d = dashboard;
    const pull = d.repos[0]?.pulls[0];
    if (!pull) throw new Error("fixture has no pull");
    const repo = `${d.repos[0]?.owner}/${d.repos[0]?.name}`;
    act(() =>
      root.render(
        <RefProvider dashboard={d}>
          <Linked text={`see #${pull.number}`} repo={repo} />
        </RefProvider>,
      ),
    );
    const link = host.querySelector("a");
    expect(link?.getAttribute("href")).toBe(`https://github.com/${repo}/issues/${pull.number}`);
    act(() => link?.focus());
    expect(tooltip()).toContain(pull.title);
    expect(tooltip()).toContain("Pull request");
    expect(fetch).not.toHaveBeenCalled();
    act(() => link?.blur());
    expect(tooltip()).toBeUndefined();
  });

  it("looks up a closed or merged item once, on first hover", async () => {
    const fetch = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({
            repo: "other/lib",
            number: 41,
            kind: "pull",
            state: "merged",
            title: "Old change",
            url: "https://github.com/other/lib/pull/41",
          }),
        ),
    );
    vi.stubGlobal("fetch", fetch);
    act(() =>
      root.render(
        <RefProvider dashboard={null}>
          <Linked text="landed in other/lib#41" />
        </RefProvider>,
      ),
    );
    const link = host.querySelector("a");
    act(() => link?.focus());
    expect(tooltip()).toContain("Loading");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tooltip()).toContain("Old change");
    expect(tooltip()).toContain("Pull request, merged");
    act(() => link?.blur());
    act(() => link?.focus());
    expect(tooltip()).toContain("Old change");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("/api/ref?repo=other%2Flib&number=41");
  });

  it("links references in a proposal title and the In flight PR rows on Home", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const w = watch.work[0];
    if (!w) throw new Error("fixture has no proposal");
    const pull = dashboard.repos.flatMap((r) => r.pulls)[0];
    if (!pull) throw new Error("fixture has no pull");
    await act(async () =>
      root.render(
        <RefProvider dashboard={dashboard}>
          <Home
            status={Status.parse({
              capo: { provider: "fake", model: "fake", tools: true },
              github: { configured: true, login: "josh" },
              repos: [],
              messages: 0,
              providers: [],
              context_tokens: 0,
            })}
            dashboard={dashboard}
            changes={null}
            jobs={jobs}
            watch={{
              ...watch,
              work: [{ ...w, title: "Depends on josh/parole#61 and #58" }],
            }}
            actions={[]}
            lastVisit={Date.now()}
            onChange={() => {}}
            onRefresh={() => {}}
            refreshing={false}
            onDiscuss={() => {}}
          />
        </RefProvider>,
      ),
    );
    const hrefs = [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("https://github.com/josh/parole/issues/61");
    expect(hrefs).toContain(`https://github.com/${w.repo}/issues/58`);
    const row = [...host.querySelectorAll("a")].find(
      (a) => a.getAttribute("href") === pull.url && a.classList.contains("truncate"),
    );
    if (!row) throw new Error("no In flight row for the pull");
    act(() => row.focus());
    expect(tooltip()).toContain(pull.title);
    expect(tooltip()).toContain("Pull request");
  });

  it("puts the tooltip above the link when there is no room below", () => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("innerHeight", 844);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(46);
    act(() =>
      root.render(
        <RefProvider dashboard={null}>
          <RefLink
            to={{ repo: "josh/fio", number: 105, url: "https://github.com/josh/fio/pull/105" }}
          >
            #105
          </RefLink>
        </RefProvider>,
      ),
    );
    const link = host.querySelector("a");
    if (!link) throw new Error("no link");
    link.getBoundingClientRect = () => ({ left: 10, top: 820, bottom: 834 }) as DOMRect;
    act(() => link.focus());
    const style = (document.querySelector('[role="tooltip"]') as HTMLElement).style;
    expect(style.bottom).toBe("28px");
    expect(style.top).toBe("");
    link.getBoundingClientRect = () => ({ left: 10, top: 100, bottom: 114 }) as DOMRect;
    act(() => link.blur());
    act(() => link.focus());
    const below = (document.querySelector('[role="tooltip"]') as HTMLElement).style;
    expect(below.top).toBe("118px");
  });
});

describe("RefCache", () => {
  it("reads kind and state from the issues API and keeps the answer", async () => {
    const gh = new FakeGitHub([], {
      "/repos/josh/fio/issues/5": {
        number: 5,
        title: "Merged one",
        html_url: "https://github.com/josh/fio/pull/5",
        state: "closed",
        pull_request: { merged_at: "2026-10-01T00:00:00Z" },
      },
      "/repos/josh/fio/issues/6": {
        number: 6,
        title: "Closed issue",
        html_url: "https://github.com/josh/fio/issues/6",
        state: "closed",
      },
      "/repos/josh/fio/issues/7": {
        number: 7,
        title: "Draft",
        html_url: "https://github.com/josh/fio/pull/7",
        state: "open",
        draft: true,
        pull_request: { merged_at: null },
      },
    });
    const cache = new RefCache(gh);
    expect(await cache.get("josh/fio", 5)).toMatchObject({ kind: "pull", state: "merged" });
    expect(await cache.get("josh/fio", 6)).toMatchObject({ kind: "issue", state: "closed" });
    expect(await cache.get("josh/fio", 7)).toMatchObject({ kind: "pull", state: "draft" });
    await cache.get("josh/fio", 5);
    expect(gh.calls.filter((c) => c.endsWith("/issues/5"))).toHaveLength(1);
    await expect(cache.get("josh/fio", 8)).rejects.toThrow("404");
  });
});
