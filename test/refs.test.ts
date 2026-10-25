import { describe, expect, it } from "vitest";
import { linkRefsMarkdown, refOfUrl, splitRefs } from "../src/client/lib/refs.ts";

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
      { repo: "a/b", number: 7, text: "https://github.com/a/b/pull/7" },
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

describe("linkRefsMarkdown", () => {
  it("links references outside code and existing links", () => {
    expect(
      linkRefsMarkdown(
        "Merged joshrotenberg/fio#56 (`a/b#1`), [x](https://e.com) and https://github.com/a/b/issues/9",
      ),
    ).toBe(
      "Merged [joshrotenberg/fio#56](https://github.com/joshrotenberg/fio/issues/56) (`a/b#1`), [x](https://e.com) and [a/b#9](https://github.com/a/b/issues/9)",
    );
  });
});

describe("refOfUrl", () => {
  it("reads issue and pull URLs only", () => {
    expect(refOfUrl("https://github.com/a/b/pull/3")).toMatchObject({ repo: "a/b", number: 3 });
    expect(refOfUrl("https://github.com/a/b")).toBeNull();
  });
});
