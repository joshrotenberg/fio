import { describe, expect, it } from "vitest";
import { refOfUrl, splitRefs } from "../src/client/lib/refs.ts";

describe("splitRefs", () => {
  it("finds owner/repo#n, GitHub URLs, and bare #n in a known repo", () => {
    expect(
      splitRefs(
        "Approve joshrotenberg/adrs#396, see https://github.com/a/b/pull/7 and #12.",
        "josh/fio",
      ),
    ).toEqual([
      "Approve ",
      { repo: "joshrotenberg/adrs", number: 396, text: "joshrotenberg/adrs#396" },
      ", see ",
      {
        repo: "a/b",
        number: 7,
        text: "https://github.com/a/b/pull/7",
        url: "https://github.com/a/b/pull/7",
      },
      " and ",
      { repo: "josh/fio", number: 12, text: "#12" },
      ".",
    ]);
  });
  it("leaves bare #n alone without a repo, and ignores anchors and paths", () => {
    expect(splitRefs("step #3")).toEqual(["step #3"]);
    expect(splitRefs("see docs/x.md#12 and a&#12;", "a/b")).toEqual([
      "see docs/x.md#12 and a&#12;",
    ]);
  });
});

describe("refOfUrl", () => {
  it("reads issue and pull URLs only", () => {
    expect(refOfUrl("https://github.com/a/b/pull/3")).toMatchObject({ repo: "a/b", number: 3 });
    expect(refOfUrl("https://github.com/a/b")).toBeNull();
  });
  it("keeps the full destination", () => {
    const u = "https://github.com/a/b/pull/99#discussion_r123";
    expect(refOfUrl(u)).toMatchObject({ number: 99, url: u });
    expect(splitRefs(`see ${u}.`)).toEqual([
      "see ",
      { repo: "a/b", number: 99, text: u, url: u },
      ".",
    ]);
  });
});
