/** A paragraph longer than this is an explanation, and the message stays one bubble. */
export const SHORT_PARAGRAPH = 320;

/** `gap` is the blank lines that separated the block from the one before it, kept verbatim. */
type Block = { text: string; prose: boolean; list: boolean; gap: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A `]:` outside a fence may close a reference definition, in any container or label shape. */
const REF_DEF = /\]:/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])(\s|$)/;
const HEADING = /^ {0,3}#{1,6}\s/;
const STRUCTURED = /^(\s*([-*+]|\d+[.)])(\s|$)|\s*\||\s*>|\s{4}|\t)/;

/**
 * Splits an assistant message into bubbles: one per short paragraph, separated by blank lines.
 * Lists, code, tables, and quotes stay in one piece with the paragraph before them. A message
 * with fewer than two prose paragraphs, a long paragraph, or a heading stays one bubble.
 */
export function splitBubbles(text: string): string[] {
  const blocks = toBlocks(text);
  if (blocks.some((b) => !isFence(b.text) && REF_DEF.test(b.text))) return [text];
  if (blocks.some((b) => b.prose && HEADING.test(b.text))) return [text];
  const prose = blocks.filter((b) => b.prose);
  if (prose.length < 2 || prose.some((b) => b.text.length > SHORT_PARAGRAPH)) return [text];
  const out: string[] = [];
  for (const b of blocks) {
    if (b.prose || !out.length) out.push(b.text);
    else out[out.length - 1] += `${b.gap}${b.text}`;
  }
  return out;
}

function isFence(block: string): boolean {
  return opening(block.split("\n")[0] ?? "") !== null;
}

/** The marker of an opening fence line, or null. A backtick fence's info string has no backticks. */
function opening(line: string): string | null {
  const m = FENCE.exec(line);
  if (!m?.[1]) return null;
  if (m[1].startsWith("`") && (m[2] ?? "").includes("`")) return null;
  return m[1];
}

/** A closing fence uses the same character, is at least as long, and has only whitespace after. */
function closes(line: string, marker: string): boolean {
  const m = FENCE.exec(line);
  const run = m?.[1];
  return (
    !!run && run[0] === marker[0] && run.length >= marker.length && (m?.[2] ?? "").trim() === ""
  );
}

/** Blocks separated by blank lines, where a fenced code block (even an unclosed one) is one block. */
function toBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  let fence: string | null = null;
  let blanks: string[] = [];
  const flush = () => {
    const first = lines[0];
    if (first !== undefined) {
      // An indented block right after a list, quote, or code is probably a continuation of it.
      // A list may start on the line after its introduction, so look at every line of the block.
      const last = blocks.at(-1);
      const continuation = !!last && (!last.prose || last.list) && /^ {2,}\S/.test(first);
      blocks.push({
        text: lines.join("\n"),
        prose: !opening(first) && !STRUCTURED.test(first) && !continuation,
        list: lines.some((l) => LIST_ITEM.test(l)),
        gap: `
${blanks
  .map(
    (b) => `${b}
`,
  )
  .join("")}`,
      });
      blanks = [];
    }
    lines = [];
  };
  for (const line of text.split("\n")) {
    const f = opening(line);
    if (fence) {
      lines.push(line);
      if (closes(line, fence)) fence = null;
    } else if (f) {
      lines.push(line);
      fence = f;
    } else if (line.trim() === "") {
      if (lines.length) flush();
      blanks.push(line);
    } else {
      lines.push(line);
    }
  }
  flush();
  return blocks;
}
