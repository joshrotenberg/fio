import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Linked, RefLink, RefMarkdown } from "../src/client/components/Refs.tsx";

const html = (md: string) => renderToStaticMarkup(<RefMarkdown>{md}</RefMarkdown>);

describe("Linked", () => {
  it.each([
    "https://github.com/a/b/pull/99#discussion_r123",
    "https://github.com/a/b/pull/99/files",
    "https://github.com/a/b/issues/99?issue=1#issuecomment-123",
  ])("preserves the full destination of %s", (url) => {
    const out = renderToStaticMarkup(<Linked text={`see ${url} now`} />);
    expect(out).toContain(`href="${url}"`);
    expect(out).toContain(`>${url}</a> now`);
  });
});

describe("RefMarkdown", () => {
  it("links references in prose, not in code or existing links", () => {
    const out = html(
      "Merged joshrotenberg/fio#56 (`a/b#1`), [x](https://e.com) and https://github.com/a/b/issues/9\n\n~~~\nc/d#2\n~~~",
    );
    expect(out).toContain('href="https://github.com/joshrotenberg/fio/issues/56"');
    expect(out).toContain(">joshrotenberg/fio#56</a>");
    expect(out).toContain(">a/b#9</a>");
    expect(out).toContain("<code>a/b#1</code>");
    expect(out).toContain("c/d#2");
    expect(out).not.toContain("c/d#2</a>");
    expect(out).toContain('href="https://e.com"');
  });
  it("keeps reference definitions working", () => {
    const out = html(
      "Filed [the issue][issue].\n\n[issue]: https://github.com/joshrotenberg/fio/issues/14",
    );
    expect(out).toContain('href="https://github.com/joshrotenberg/fio/issues/14"');
    expect(out).toContain(">the issue</a>");
  });
  it("keeps comment anchors on GitHub URLs", () => {
    const out = html("See https://github.com/a/b/pull/99#discussion_r123 now");
    expect(out).toContain('href="https://github.com/a/b/pull/99#discussion_r123"');
    expect(out).toContain(">a/b#99</a>");
  });
});

describe("RefLink", () => {
  it("renders the destination of the reference it is given", () => {
    expect(
      renderToStaticMarkup(
        <RefLink repo="a/b" number={70}>
          #70
        </RefLink>,
      ),
    ).toContain("a/b/issues/70");
  });
});
