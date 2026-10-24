import { describe, expect, it } from "vitest";
import { classify, githubError, isConflict, isMoved } from "../src/server/mergeable.ts";

const pr = (state: Record<string, unknown> = {}) => ({
  state: "open",
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  head: { sha: "abc1234ff" },
  ...state,
});

describe("classify", () => {
  it("lets clean, has_hooks, and unstable through and holds the rest", () => {
    expect(classify(pr()).kind).toBe("ok");
    expect(classify(pr({ mergeable_state: "has_hooks" })).kind).toBe("ok");
    expect(classify(pr({ mergeable_state: "unstable" })).kind).toBe("ok");
    expect(classify(pr({ mergeable: false, mergeable_state: "dirty" })).kind).toBe("conflict");
    expect(classify(pr({ mergeable: null, mergeable_state: "unknown" })).kind).toBe("wait");
    expect(classify(pr({ mergeable_state: "blocked" }))).toEqual({
      kind: "refused",
      reason: "mergeable state blocked",
    });
    expect(classify(pr({ merged: true }))).toEqual({ kind: "refused", reason: "already merged" });
  });

  it("reports a head that is not the pinned one before anything else", () => {
    expect(classify(pr({ mergeable_state: "dirty" }), "0000000aa")).toMatchObject({
      kind: "moved",
      reason: "head moved from 0000000 to abc1234",
    });
    expect(classify(pr(), "abc1234ff").kind).toBe("ok");
  });
});

describe("githubError", () => {
  it("keeps the status and GitHub's message", () => {
    const e = githubError(
      new Error(
        'GitHub 405 for PUT /repos/a/b/pulls/1/merge: {"message":"Pull Request has merge conflicts","documentation_url":"https://docs.github.com/rest"}',
      ),
    );
    expect(e).toEqual({ status: 405, message: "405 Pull Request has merge conflicts" });
    expect(isConflict(e)).toBe(true);
    expect(isMoved(e)).toBe(false);
  });

  it("reads the message from a body cut off at the length limit", () => {
    expect(
      githubError('GitHub 409 for PUT /x: {"message":"Head branch was modified","documentation_u')
        .message,
    ).toBe("409 Head branch was modified");
    expect(githubError("no approving review of this head")).toEqual({
      status: null,
      message: "no approving review of this head",
    });
  });
});
