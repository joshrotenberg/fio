/** A paragraph longer than this is an explanation, and the message stays one bubble. */
export const SHORT_PARAGRAPH = 320;

type Block = { text: string; prose: boolean };

const FENCE = /^ {0,3}(```|~~~)/;
const HEADING = /^ {0,3}#{1,6}\s/;
const STRUCTURED = /^(\s*([-*+]|\d+[.)])\s|\s*\||\s*>|\s{4}|\t)/;

/**
 * Splits an assistant message into bubbles: one per short paragraph, separated by blank lines.
 * Lists, code, tables, and quotes stay in one piece with the paragraph before them. A message
 * with fewer than two prose paragraphs, a long paragraph, or a heading stays one bubble.
 */
export function splitBubbles(text: string): string[] {
  const blocks = toBlocks(text);
  if (blocks.some((b) => b.prose && HEADING.test(b.text))) return [text];
  const prose = blocks.filter((b) => b.prose);
  if (prose.length < 2 || prose.some((b) => b.text.length > SHORT_PARAGRAPH)) return [text];
  const out: string[] = [];
  for (const b of blocks) {
    if (b.prose || !out.length) out.push(b.text);
    else out[out.length - 1] += `\n\n${b.text}`;
  }
  return out;
}

/** Blocks separated by blank lines, where a fenced code block (even an unclosed one) is one block. */
function toBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const first = lines[0];
    if (first !== undefined) {
      blocks.push({ text: lines.join("\n"), prose: !FENCE.test(first) && !STRUCTURED.test(first) });
    }
    lines = [];
  };
  for (const line of text.split("\n")) {
    const f = FENCE.exec(line)?.[1];
    if (fence) {
      lines.push(line);
      if (f === fence) fence = null;
    } else if (f) {
      lines.push(line);
      fence = f;
    } else if (line.trim() === "") {
      flush();
    } else {
      lines.push(line);
    }
  }
  flush();
  return blocks;
}
