import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProposalCard } from "../src/client/components/Chat.tsx";
import { WriteCard } from "../src/client/components/home/WriteCard.tsx";
import { jobContext } from "../src/client/lib/discussion.ts";
import type { Action } from "../src/server/actions.ts";
import { GitHubApi } from "../src/server/github.ts";
import { encodeRef, performWrite } from "../src/server/writes.ts";

describe("merge branch deletion", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes # and % in the branch before the request leaves", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      const pull = {
        state: "open",
        merged: false,
        mergeable: true,
        mergeable_state: "clean",
        head: { sha: "h" },
      };
      return new Response(JSON.stringify(String(url).endsWith("/pulls/7") ? pull : {}), {
        status: 200,
      });
    });
    const gh = new GitHubApi("t");
    const action = {
      kind: "merge_pull_request",
      input: { repo: "josh/fio", number: 7, method: "squash", sha: "h", branch: "feat/issue#4%2F" },
    } as unknown as Action;
    await performWrite(gh, action);
    expect(urls.at(-1)).toBe(
      "https://api.github.com/repos/josh/fio/git/refs/heads/feat/issue%234%252F",
    );
  });

  it("keeps the slashes between path components", () => {
    expect(encodeRef("a/b c/d")).toBe("a/b%20c/d");
  });
});

describe("ProposalCard", () => {
  const card = (summary: string) =>
    renderToStaticMarkup(
      createElement(ProposalCard, {
        proposal: { id: "1", kind: "create_pull_request", summary, input: {}, status: "proposed" },
        onResolved: () => {},
      }),
    );

  it("shows the target branch and draft state from the summary", () => {
    const a = card("Open draft PR on josh/fio, feat/b into main: feat: b");
    const b = card("Open ready PR on josh/fio, feat/b into release: feat: b");
    expect(a).toContain("feat/b into main");
    expect(a).toContain("draft PR");
    expect(b).toContain("feat/b into release");
    expect(b).toContain("ready PR");
  });
});

describe("dashboard WriteCard", () => {
  const base = {
    id: "1",
    kind: "comment_on_issue",
    summary: "Comment on josh/fio#3",
    input: { repo: "josh/fio", number: 3, body: "Looks good to merge." },
    status: "proposed",
    result: null,
    error: null,
    created_at: Date.now(),
    resolved_at: null,
  };

  it("shows the body that would be published, with Confirm", () => {
    const html = renderToStaticMarkup(createElement(WriteCard, { action: base }));
    expect(html).toContain("Looks good to merge.");
    expect(html).toContain("Confirm");
  });

  it("keeps a failed write visible with its error and a way to dismiss it", () => {
    const html = renderToStaticMarkup(
      createElement(WriteCard, {
        action: {
          ...base,
          status: "failed",
          error: "403 permission denied",
          resolved_at: Date.now(),
        },
      }),
    );
    expect(html).toContain("failed, just now: 403 permission denied");
    expect(html).toContain("Dismiss");
    expect(html).not.toContain("Confirm");
    expect(html).not.toContain("Try again");
  });

  it("shows GitHub's message for a failed write, a count, and Try again when it may pass", () => {
    const html = renderToStaticMarkup(
      createElement(WriteCard, {
        action: {
          ...base,
          status: "failed",
          error:
            'GitHub 502 for POST /repos/josh/fio/issues/3/comments: {"message":"Server Error","documentation_url":"https://docs.github.com/rest"}',
          resolved_at: Date.now(),
        },
        failures: 3,
      }),
    );
    expect(html).toContain("failed 3 times, last just now: GitHub 502: Server Error");
    expect(html).not.toContain("documentation_url");
    expect(html).toContain("Try again");
  });
});

describe("dashboard request errors and discuss context", () => {
  it("shows a failed confirm request on the card and keeps the buttons", () => {
    const html = renderToStaticMarkup(
      createElement(WriteCard, {
        action: {
          id: "a1",
          tool: "comment_on_issue",
          summary: "Comment on josh/fio#1",
          input: { repo: "josh/fio", body: "hi" },
          status: "proposed",
          result: null,
          error: null,
          created_at: 1,
          resolved_at: null,
        } as never,
        error: "approval backend unavailable",
      }),
    );
    expect(html).toContain("approval backend unavailable");
    expect(html).toContain("Confirm");
  });

  it("names the job, repo, item and report when discussing an attention item", () => {
    const { text } = jobContext(
      {
        id: "abcdef123456",
        input: {},
        kind: "subagent",
        project: "josh/fio",
        result: {
          done: "built it",
          next: "",
          blockers: "",
          decisions: "",
          snippet: "",
          attention: [],
        },
      } as never,
      { id: "att1", text: "What should happen next?" },
    );
    expect(text).toContain("abcdef12");
    expect(text).toContain("josh/fio");
    expect(text).toContain("att1");
    expect(text).toContain("Done: built it");
  });
});
