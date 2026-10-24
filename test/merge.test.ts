import { describe, expect, it } from "vitest";
import { mergePull } from "../src/server/github.ts";
import { FakeGitHub } from "./fakes.ts";

const settings = (squash: boolean, merge: boolean, rebase: boolean) => ({
  "/repos/josh/adrs": {
    allow_squash_merge: squash,
    allow_merge_commit: merge,
    allow_rebase_merge: rebase,
  },
});

describe("mergePull", () => {
  it("squashes when the repo allows it", async () => {
    const gh = new FakeGitHub([], settings(true, true, true));
    const r = await mergePull(gh, { repo: "josh/adrs", number: 4, sha: "s" });
    expect(r.method).toBe("squash");
    expect(gh.requests[0]?.body).toEqual({ merge_method: "squash", sha: "s" });
  });

  it("rebases in a repo that allows only rebase merges", async () => {
    const gh = new FakeGitHub([], settings(false, false, true));
    const r = await mergePull(gh, { repo: "josh/adrs", number: 4 });
    expect(r.method).toBe("rebase");
    expect(gh.requests[0]?.body).toEqual({ merge_method: "rebase" });
  });

  it("keeps an allowed preference", async () => {
    const gh = new FakeGitHub([], settings(true, true, true));
    expect((await mergePull(gh, { repo: "josh/adrs", number: 4, prefer: "merge" })).method).toBe(
      "merge",
    );
  });

  it("falls back to the preference when the repo settings cannot be read", async () => {
    const gh = new FakeGitHub();
    expect((await mergePull(gh, { repo: "josh/adrs", number: 4 })).method).toBe("squash");
  });

  it("refuses when the repo allows no method", async () => {
    const gh = new FakeGitHub([], settings(false, false, false));
    await expect(mergePull(gh, { repo: "josh/adrs", number: 4 })).rejects.toThrow(
      "allows no merge method",
    );
    expect(gh.requests).toEqual([]);
  });
});
