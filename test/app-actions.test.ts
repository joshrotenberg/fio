import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { Store } from "../src/server/db.ts";
import { build, sse } from "./app-harness.ts";
import { call, done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

describe("confirmed writes", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("confirms a card from the chat with the tool result as the record", async () => {
    const store = new Store(":memory:");
    const card = new ActionStore(store.db).propose(
      "file_issue",
      { repo: "josh/fio", title: "fix: thing" },
      "File issue on josh/fio: fix: thing",
    );
    const provider = new FakeProvider([
      [call("c1", "confirm_action", { id: card.id.slice(0, 8) }), done("tool_calls")],
      [text("Filed it."), done()],
    ]);
    const { app, github } = build({ provider, store });
    await sse(await app.request("/api/chat", post({ text: "yes, file it" })));
    expect(github.posts.map((p) => p.path)).toEqual(["/repos/josh/fio/issues"]);
    const parts = store.list().map((m) => m.parts[0]);
    // The call is followed directly by its result: no note lands between them.
    const at = parts.findIndex((p) => p?.type === "tool_call");
    expect(parts[at + 1]).toMatchObject({ type: "tool_result", name: "confirm_action" });
    expect(parts[at + 1]?.type === "tool_result" && parts[at + 1]).toMatchObject({
      is_error: false,
    });
    expect(JSON.stringify(parts[at + 1])).toContain(
      "Filed https://github.com/josh/fio/issues/99: fix: thing",
    );
    expect(parts.at(-1)).toMatchObject({ type: "text", text: "Filed it." });
  });

  it("proposes an issue from the chat, files it only on confirm, and notes it in the conversation", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "propose_issue", {
          repo: "josh/fio",
          title: "fix: thing",
          body: "why",
          labels: ["p2"],
        }),
        done("tool_calls"),
      ],
      [text("Proposed it."), done()],
    ]);
    const { app, store, github, actions } = build({ provider });
    const events = await sse(
      await app.request("/api/chat", post({ text: "file an issue for the thing" })),
    );
    const proposal = events.find((e) => e.event === "proposal")?.data as {
      id: string;
      summary: string;
    };
    expect(proposal.summary).toBe("File issue on josh/fio: fix: thing");
    expect(github.posts).toEqual([]);
    expect(actions.list("proposed")).toHaveLength(1);

    const confirmed = await (
      await app.request(`/api/actions/${proposal.id}/confirm`, { method: "POST" })
    ).json();
    expect(confirmed).toMatchObject({ status: "done", result: { number: 99 } });
    expect(github.posts).toEqual([
      {
        path: "/repos/josh/fio/issues",
        body: { title: "fix: thing", body: "why", labels: ["p2"] },
      },
    ]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Filed https://github.com/josh/fio/issues/99: fix: thing",
    });
    // A second confirm does nothing.
    expect(
      (await (await app.request(`/api/actions/${proposal.id}/confirm`, { method: "POST" })).json())
        .status,
    ).toBe("done");
    expect(github.posts).toHaveLength(1);
  });

  it("dismisses a proposal", async () => {
    const { app, actions, github } = build();
    const a = actions.propose(
      "file_issue",
      { repo: "josh/fio", title: "feat: x" },
      "File issue on josh/fio: feat: x",
    );
    expect(
      (await (await app.request(`/api/actions/${a.id}/dismiss`, { method: "POST" })).json()).status,
    ).toBe("dismissed");
    expect(
      (await (await app.request(`/api/actions/${a.id}/confirm`, { method: "POST" })).json()).status,
    ).toBe("dismissed");
    expect(github.posts).toEqual([]);
  });

  it("dismisses a failed write, or proposes it again to confirm once more", async () => {
    const { app, actions } = build();
    const fail = async () => {
      const a = actions.propose(
        "file_issue",
        { repo: "josh/fio", title: "feat: x" },
        "File issue on josh/fio: feat: x",
      );
      await actions.confirm(a.id, async () => {
        throw new Error("GitHub 502 for POST /repos/josh/fio/issues: {}");
      });
      return a;
    };
    const first = await fail();
    expect(
      (await (await app.request(`/api/actions/${first.id}/dismiss`, { method: "POST" })).json())
        .status,
    ).toBe("dismissed");
    const second = await fail();
    const again = await (
      await app.request(`/api/actions/${second.id}/retry`, { method: "POST" })
    ).json();
    expect(again.status).toBe("proposed");
    expect(again.id).not.toBe(second.id);
    expect(again.input).toEqual(second.input);
    expect(actions.get(second.id)?.status).toBe("dismissed");
  });
});

describe("GitHub writes behind confirmation", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const confirm = async (app: ReturnType<typeof build>["app"], id: string) =>
    (await app.request(`/api/actions/${id}/confirm`, { method: "POST" })).json();
  const openPull = {
    title: "feat: thing 7",
    state: "open",
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { sha: "head7", ref: "feat/thing-7", repo: { full_name: "josh/fio" } },
  };
  const gh = () =>
    new FakeGitHub([repo("fio")], {
      "/repos/josh/fio/pulls/7": openPull,
      "/repos/josh/fio/pulls/8": { ...openPull, state: "closed", merged: true },
      "/repos/josh/fio": { default_branch: "main" },
    });

  it("every write tool records a proposal and writes nothing on its own", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "propose_issue", { repo: "josh/fio", title: "fix: a" }),
        call("c2", "comment_on_issue", { repo: "josh/fio", number: 4, body: "on it" }),
        call("c3", "set_labels", { repo: "josh/fio", number: 4, add: ["p1"] }),
        call("c4", "close_issue", { repo: "josh/fio", number: 5 }),
        call("c5", "create_pull_request", {
          repo: "josh/fio",
          title: "feat: b",
          head: "feat/b",
        }),
        call("c6", "merge_pull_request", { repo: "josh/fio", number: 7 }),
        done("tool_calls"),
      ],
      [text("Six cards."), done()],
    ]);
    const github = gh();
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "do all of it" })));
    expect(
      events.filter((e) => e.event === "proposal").map((e) => (e.data as { kind: string }).kind),
    ).toEqual([
      "file_issue",
      "comment_on_issue",
      "set_labels",
      "close_issue",
      "create_pull_request",
      "merge_pull_request",
    ]);
    expect(actions.list("proposed")).toHaveLength(6);
    expect(github.posts).toEqual([]);
    expect(github.requests).toEqual([]);
    // The PR card carries the resolved base and the draft state.
    expect(actions.list().find((a) => a.kind === "create_pull_request")).toMatchObject({
      input: { base: "main", draft: true },
      summary: "Open draft PR on josh/fio, feat/b into main: feat: b",
    });
    // The merge pins the head it was proposed against.
    expect(actions.list().find((a) => a.kind === "merge_pull_request")?.input).toMatchObject({
      sha: "head7",
      branch: "feat/thing-7",
      method: "squash",
    });
  });

  it("labels an issue only on confirm and notes the result in the conversation", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "set_labels", {
          repo: "josh/fio",
          number: 4,
          add: ["p1", "area/github"],
          remove: ["p3"],
        }),
        done("tool_calls"),
      ],
      [text("Proposed."), done()],
    ]);
    const github = gh();
    const { app, store } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "make #4 p1" })));
    const p = events.find((e) => e.event === "proposal")?.data as { id: string; summary: string };
    expect(p.summary).toBe("Labels on josh/fio#4: +p1 +area/github -p3");
    expect(github.posts).toEqual([]);

    expect(await confirm(app, p.id)).toMatchObject({ status: "done" });
    expect(github.posts).toEqual([
      { path: "/repos/josh/fio/issues/4/labels", body: { labels: ["p1", "area/github"] } },
    ]);
    expect(github.requests).toEqual([
      { method: "DELETE", path: "/repos/josh/fio/issues/4/labels/p3", body: undefined },
    ]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "Labels on josh/fio#4: +p1 +area/github -p3: done (https://github.com/josh/fio/issues/4)",
    });
  });

  it("runs each confirmed kind against the right endpoint", async () => {
    const github = gh();
    const { app, actions } = build({ github });
    const ids = [
      actions.propose("comment_on_issue", { repo: "josh/fio", number: 4, body: "hi" }, "c"),
      actions.propose(
        "close_issue",
        { repo: "josh/fio", number: 5, reason: "not_planned", comment: "dup" },
        "x",
      ),
      actions.propose(
        "create_pull_request",
        { repo: "josh/fio", title: "feat: b", head: "feat/b", body: "Closes josh/fio#4" },
        "o",
      ),
      actions.propose(
        "merge_pull_request",
        { repo: "josh/fio", number: 7, sha: "head7", branch: "feat/thing-7" },
        "m",
      ),
    ].map((a) => a.id);
    const results = [];
    for (const id of ids) results.push(await confirm(app, id));
    expect(results.map((r) => r.status)).toEqual(["done", "done", "done", "done"]);
    expect(github.posts).toEqual([
      { path: "/repos/josh/fio/issues/4/comments", body: { body: "hi" } },
      { path: "/repos/josh/fio/issues/5/comments", body: { body: "dup" } },
      {
        path: "/repos/josh/fio/pulls",
        body: {
          title: "feat: b",
          body: "Closes josh/fio#4",
          head: "feat/b",
          base: "main",
          draft: true,
        },
      },
    ]);
    expect(github.requests).toEqual([
      {
        method: "PATCH",
        path: "/repos/josh/fio/issues/5",
        body: { state: "closed", state_reason: "not_planned" },
      },
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "squash", sha: "head7" },
      },
      { method: "DELETE", path: "/repos/josh/fio/git/refs/heads/feat/thing-7", body: undefined },
    ]);
    expect(results[3]).toMatchObject({ result: { merged: true, sha: "mergesha" } });
  });

  it("runs a write once when confirmed twice at the same time", async () => {
    const github = gh();
    const { app, actions, store } = build({ github });
    const a = actions.propose("comment_on_issue", { repo: "josh/fio", number: 4, body: "x" }, "c");
    const before = store.list().length;
    await Promise.all([confirm(app, a.id), confirm(app, a.id)]);
    expect(github.posts).toHaveLength(1);
    expect(actions.get(a.id)?.status).toBe("done");
    expect(store.list().length).toBe(before + 1);
  });

  it("uses an allowed method after confirming a mergeable pull request", async () => {
    const github = gh();
    github.setRest("/repos/josh/fio", {
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
    });
    const { app, actions } = build({ github });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "josh/fio", number: 7, sha: "head7", method: "squash" },
      "Merge josh/fio#7",
    );
    expect(await confirm(app, a.id)).toMatchObject({
      status: "done",
      result: { merged: true, method: "rebase" },
    });
    expect(github.requests).toEqual([
      {
        method: "PUT",
        path: "/repos/josh/fio/pulls/7/merge",
        body: { merge_method: "rebase", sha: "head7" },
      },
    ]);
  });

  it("records a failed write and says so in the conversation", async () => {
    const github = gh();
    github.request = async () => {
      throw new Error(
        'GitHub 405 for PUT /repos/josh/fio/pulls/7/merge: {"message":"Pull Request is not mergeable"}',
      );
    };
    const { app, actions, store } = build({ github });
    const a = actions.propose(
      "merge_pull_request",
      { repo: "josh/fio", number: 7, sha: "head7" },
      "Merge josh/fio#7",
    );
    expect(await confirm(app, a.id)).toMatchObject({
      status: "failed",
      error: "not merged: 405 Pull Request is not mergeable",
    });
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Merge josh/fio#7: failed (not merged: 405 Pull Request is not mergeable)",
    });
  });

  it("never calls merge on a conflicting, uncomputed, or moved pull request", async () => {
    const cases = [
      [
        { mergeable: false, mergeable_state: "dirty" },
        "head7",
        "merge conflicts; resolve them first",
      ],
      [
        { mergeable: null, mergeable_state: "unknown" },
        "head7",
        "GitHub has not computed mergeability yet; try again shortly",
      ],
      [{}, "old", "head moved from old to head7 since the proposal; propose the merge again"],
    ] as const;
    for (const [state, sha, error] of cases) {
      const github = new FakeGitHub([repo("fio")], {
        "/repos/josh/fio/pulls/7": { ...openPull, ...state },
      });
      const { app, actions } = build({ github });
      const a = actions.propose("merge_pull_request", { repo: "josh/fio", number: 7, sha }, "m");
      expect(await confirm(app, a.id)).toMatchObject({
        status: "failed",
        error: `not merged: ${error}`,
      });
      expect(github.requests).toEqual([]);
    }
  });

  it("does not propose merging a pull request GitHub reports as conflicting", async () => {
    const provider = new FakeProvider([
      [call("c1", "merge_pull_request", { repo: "josh/fio", number: 7 }), done("tool_calls")],
      [text("It conflicts."), done()],
    ]);
    const github = new FakeGitHub([repo("fio")], {
      "/repos/josh/fio/pulls/7": { ...openPull, mergeable: false, mergeable_state: "dirty" },
    });
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "merge #7" })));
    expect(events.find((e) => e.event === "tool_result")?.data).toMatchObject({ is_error: true });
    expect(actions.list()).toEqual([]);
  });

  it("does not propose merging a pull request that is already merged", async () => {
    const provider = new FakeProvider([
      [call("c1", "merge_pull_request", { repo: "josh/fio", number: 8 }), done("tool_calls")],
      [text("It is merged."), done()],
    ]);
    const github = gh();
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "merge #8" })));
    expect(events.find((e) => e.event === "tool_result")?.data).toMatchObject({ is_error: true });
    expect(actions.list()).toEqual([]);
  });

  it("rejects a label proposal with nothing to change", async () => {
    const { actions } = build();
    expect(() => actions.propose("set_labels", { repo: "josh/fio", number: 4 }, "l")).toThrow();
  });
});

describe("the repo list from the chat", () => {
  const post = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("adds and removes a repo only on confirm, and the dashboard reads the new list", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "add_repo", { repo: "josh/Fresh" }),
        call("c2", "remove_repo", { repo: "Josh/Parole" }),
        done("tool_calls"),
      ],
      [text("Two cards."), done()],
    ]);
    const github = new FakeGitHub([repo("fio")], {
      "/repos/josh/Fresh": { full_name: "josh/fresh" },
    });
    const { app, actions, repos, store } = build({ provider, github });
    const events = await sse(
      await app.request("/api/chat", post({ text: "swap parole for fresh" })),
    );
    const cards = events
      .filter((e) => e.event === "proposal")
      .map((e) => e.data as { id: string; kind: string; summary: string });
    expect(cards.map((c) => c.summary)).toEqual([
      "Add josh/fresh to the repos fio manages",
      "Remove josh/parole from the repos fio manages",
    ]);
    expect(repos.list()).toEqual(["josh/fio", "josh/parole"]);
    expect(actions.list("proposed")).toHaveLength(2);

    for (const c of cards) {
      const a = await (
        await app.request(`/api/actions/${c.id}/confirm`, { method: "POST" })
      ).json();
      expect(a.status).toBe("done");
    }
    expect(repos.list()).toEqual(["josh/fio", "josh/fresh"]);
    expect(store.list().at(-1)?.parts[0]).toMatchObject({
      text: "Removed josh/parole from the repos fio manages",
    });
    expect((await (await app.request("/api/status")).json()).repos).toEqual([
      "josh/fio",
      "josh/fresh",
    ]);
    await app.request("/api/repos?refresh=1");
    expect(github.calls.filter((c) => c.startsWith("dashboard")).at(-1)).toBe(
      "dashboard josh/fio,josh/fresh",
    );
    // Nothing went to GitHub but the read that checked the repo exists.
    expect(github.posts).toEqual([]);
    expect(github.requests).toEqual([]);
  });

  it("does not propose a repo that is missing, already listed, or not listed", async () => {
    const provider = new FakeProvider([
      [
        call("c1", "add_repo", { repo: "josh/ghost" }),
        call("c2", "add_repo", { repo: "josh/fio" }),
        call("c3", "remove_repo", { repo: "josh/other" }),
        done("tool_calls"),
      ],
      [text("None of those."), done()],
    ]);
    const github = new FakeGitHub([], { "/repos/josh/fio": { full_name: "josh/fio" } });
    const { app, actions } = build({ provider, github });
    const events = await sse(await app.request("/api/chat", post({ text: "try" })));
    expect(events.filter((e) => e.event === "proposal")).toEqual([]);
    expect(actions.list()).toEqual([]);
    const errors = events
      .filter((e) => e.event === "tool_result")
      .map((e) => JSON.stringify(e.data));
    expect(errors.some((e) => e.includes("404"))).toBe(true);
    expect(errors.some((e) => e.includes("already in the list"))).toBe(true);
    expect(errors.some((e) => e.includes("not in the list"))).toBe(true);
  });

  it("a confirm that finds the list already changed fails and says so", async () => {
    const { app, actions, repos } = build();
    const a = actions.propose("remove_repo", { repo: "josh/parole" }, "r");
    repos.remove("josh/parole");
    const res = await (
      await app.request(`/api/actions/${a.id}/confirm`, { method: "POST" })
    ).json();
    expect(res).toMatchObject({ status: "failed", error: "josh/parole is not in the list" });
  });
});
