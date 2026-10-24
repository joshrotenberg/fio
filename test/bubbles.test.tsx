import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { capoSystem } from "../src/server/prompts.ts";
import { SHORT_PARAGRAPH, splitBubbles } from "../src/shared/bubbles.ts";

describe("splitBubbles", () => {
  it("gives each short paragraph its own bubble", () => {
    expect(splitBubbles("Filed the issue.\n\nLabeled it p2.\n\n\nNext is the review.")).toEqual([
      "Filed the issue.",
      "Labeled it p2.",
      "Next is the review.",
    ]);
  });

  it("keeps one paragraph, or one with a list, as one bubble", () => {
    expect(splitBubbles("Just one thing.")).toEqual(["Just one thing."]);
    const listed = "Open PRs:\n\n- #1 one\n\n- #2 two";
    expect(splitBubbles(listed)).toEqual([listed]);
  });

  it("keeps a list and code with the paragraph that introduces them", () => {
    const text = [
      "Checked the PRs:",
      "",
      "- #1 green",
      "",
      "- #2 red",
      "  continued",
      "",
      "Here is the fix:",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Want me to push it?",
    ].join("\n");
    expect(splitBubbles(text)).toEqual([
      "Checked the PRs:\n\n- #1 green\n\n- #2 red\n  continued",
      "Here is the fix:\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "Want me to push it?",
    ]);
  });

  it("keeps an unclosed fence whole while it streams", () => {
    expect(splitBubbles("First.\n\nSecond:\n\n```\na\n\nb")).toEqual([
      "First.",
      "Second:\n\n```\na\n\nb",
    ]);
  });

  it("does not split a long explanation or a document with headings", () => {
    const long = `Short.\n\n${"word ".repeat(SHORT_PARAGRAPH / 4)}`;
    expect(splitBubbles(long)).toEqual([long]);
    const doc = "## Plan\n\nStep one.\n\nStep two.";
    expect(splitBubbles(doc)).toEqual([doc]);
  });

  it("keeps a continuation paragraph inside its list item", () => {
    const text =
      "Checked these:\n\n- First item.\n\n  A second paragraph in the same item.\n\nDone.";
    expect(splitBubbles(text)).toEqual([
      "Checked these:\n\n- First item.\n\n  A second paragraph in the same item.",
      "Done.",
    ]);
  });

  it("keeps a continuation inside a list that starts on the line after its introduction", () => {
    const bullet =
      "Checked these:\n- First item.\n\n  A second paragraph in the same item.\n\nDone.";
    expect(splitBubbles(bullet)).toEqual([
      "Checked these:\n- First item.\n\n  A second paragraph in the same item.",
      "Done.",
    ]);
    const numbered =
      "Checked these:\n1. First item.\n\n   A second paragraph in the same item.\n\nDone.";
    expect(splitBubbles(numbered)).toEqual([
      "Checked these:\n1. First item.\n\n   A second paragraph in the same item.",
      "Done.",
    ]);
  });

  it("closes a fence only with a marker at least as long as the opening one", () => {
    const text = "Example:\n\n````md\n```\n\ninside code\n\n````\n\nDone.";
    expect(splitBubbles(text)).toEqual(["Example:\n\n````md\n```\n\ninside code\n\n````", "Done."]);
    const open = "A.\n\n```\nx\n``` trailing\n\ny\n\nB.";
    expect(splitBubbles(open)).toEqual([open]);
  });

  it("keeps a message with reference link definitions whole", () => {
    const text =
      "Filed [the issue][issue].\n\nLabeled it p2.\n\n[issue]: https://github.com/joshrotenberg/fio/issues/14";
    expect(splitBubbles(text)).toEqual([text]);
  });

  it("keeps a reference definition with its destination on the next line whole", () => {
    const text =
      "Filed [the issue][issue].\n\nLabeled it p2.\n\n[issue]:\n  https://github.com/x/y/issues/14";
    expect(splitBubbles(text)).toEqual([text]);
  });

  it("keeps a message whole when a reference definition sits in a quote or list", () => {
    const head = "Filed [the issue][issue].\n\nLabeled it p2.\n\n";
    for (const def of [
      "> [issue]: https://github.com/x/y/issues/14",
      "- [issue]: https://github.com/x/y/issues/14",
      "1. [issue]: https://github.com/x/y/issues/14",
      "    [issue]: https://github.com/x/y/issues/14",
      "- > [issue]: https://github.com/x/y/issues/14",
      "[issue\nnumber]: https://github.com/x/y/issues/14",
    ])
      expect(splitBubbles(head + def)).toEqual([head + def]);
  });

  it("keeps continuations when the list marker is on its own line", () => {
    for (const [marker, pad] of [
      ["-", "  "],
      ["1.", "   "],
    ] as const) {
      const text = `Checked these:\n\n${marker}\n${pad}First item.\n\n${pad}A second paragraph.\n\nDone.`;
      expect(splitBubbles(text)).toEqual([
        `Checked these:\n\n${marker}\n${pad}First item.\n\n${pad}A second paragraph.`,
        "Done.",
      ]);
    }
  });

  it("does not change leading indentation of an unsplit message", () => {
    const text = "    npm run check\n    npm run build";
    expect(splitBubbles(text)).toEqual([text]);
  });

  it("keeps repeated blank lines inside an indented code block", () => {
    const text = 'Example:\n\n    print("""first\n\n\n    second""")\n\nDone.';
    expect(splitBubbles(text)).toEqual([
      'Example:\n\n    print("""first\n\n\n    second""")',
      "Done.",
    ]);
  });
});

describe("reference definitions", () => {
  const render = (bubbles: string[]) =>
    bubbles.map((b) => renderToStaticMarkup(<Markdown>{b}</Markdown>)).join("");
  const cases: Record<string, string> = {
    "after a backtick fence":
      "Filed [the issue][issue].\n\nExample:\n\n```text\nexample\n```\n[issue]: https://github.com/joshrotenberg/fio/issues/14",
    "after a tilde fence":
      "Filed [the issue][issue].\n\nExample:\n\n~~~text\nexample\n~~~\n[issue]: https://github.com/joshrotenberg/fio/issues/14",
    "in a nested container":
      "Filed [the issue][issue].\n\nLabeled it p2.\n\n- > [issue]: https://github.com/joshrotenberg/fio/issues/14",
    "after a fence opened on a bullet line":
      "Filed [the issue][issue].\n\nExample:\n\n- ```text\n  example\n  ```\n\n[issue]: https://github.com/joshrotenberg/fio/issues/14",
    "after a fence opened on a numbered line":
      "Filed [the issue][issue].\n\nExample:\n\n1. ~~~text\n   example\n   ~~~\n\n[issue]: https://github.com/joshrotenberg/fio/issues/14",
    "with a multiline label":
      "Filed [the issue][issue number].\n\nLabeled it p2.\n\n[issue\nnumber]: https://github.com/joshrotenberg/fio/issues/14",
  };
  for (const [name, text] of Object.entries(cases)) {
    it(`keeps the link clickable ${name}`, () => {
      const bubbles = splitBubbles(text);
      expect(bubbles.every((b) => b.trim() !== "")).toBe(true);
      expect(render(bubbles)).toContain('href="https://github.com/joshrotenberg/fio/issues/14"');
      expect(render(bubbles)).not.toContain("[the issue]");
    });
  }

  it("keeps a message whole when a fence contains ]:", () => {
    expect(splitBubbles("One.\n\n```\na]: b\n```\n\nTwo.")).toHaveLength(1);
  });
});

describe("capoSystem", () => {
  it("asks for one short paragraph per action", () => {
    const dashboard = { repos: [], fetched_at: 0 } as unknown as Parameters<
      typeof capoSystem
    >[0]["dashboard"];
    const s = capoSystem({ repos: [], dashboard, tools: true });
    expect(s).toContain("its own short paragraph");
    expect(s).toContain("own bubble");
  });
});
