import { z } from "zod";
import { type Message, messageText } from "../../shared/schema.ts";
import type { Provider } from "../providers/types.ts";
import type { RecordStore } from "../records.ts";

const Summary = z.object({
  summary: z
    .string()
    .describe("The running summary of the conversation so far, rewritten to include the new span."),
});

export const SUMMARY_SYSTEM =
  "You keep the running summary of one long conversation between a developer and fio, a development agent. Fold the new span into the existing summary: keep decisions, open questions, preferences, names of repos, issues, PRs and files, and anything the person asked to remember. Drop chit-chat and tool noise. Plain prose, under 600 words, no em dashes.";

export type SummarizeDeps = {
  provider: Provider;
  records: RecordStore;
  /** Messages older than the context window, oldest first. */
  dropped: () => Message[];
  /** Messages in an id range, for the span since the last summary. */
  range: (afterId: number, upToId: number) => Message[];
  /** How many newly dropped messages it takes to summarize again. */
  threshold?: number;
};

/** The latest summary and the message id it runs up to. */
export function currentSummary(records: RecordStore): { text: string; upTo: number } | null {
  const r = records.latest("summary");
  return r ? { text: r.text, upTo: Number(r.source) || 0 } : null;
}

/**
 * Keep the conversation's earlier part as a summary: when enough messages have fallen out of
 * the context window since the last summary, ask the provider for a new one that folds the
 * span in. Plain function, provider injected, so tests use a fake.
 */
export async function maybeSummarize(
  deps: SummarizeDeps,
): Promise<{ summarized: number; upTo: number } | null> {
  const threshold = deps.threshold ?? 20;
  const dropped = deps.dropped();
  const last = dropped.at(-1);
  if (!last) return null;
  const current = currentSummary(deps.records);
  const since = current?.upTo ?? 0;
  const span = deps.range(since, last.id);
  if (span.length < threshold) return null;
  const text = renderSpan(span);
  const prompt = [
    current ? `Existing summary:\n${current.text}` : "There is no summary yet.",
    "",
    `New span of ${span.length} messages to fold in:`,
    text,
  ].join("\n");
  const { data } = await deps.provider.json({ system: SUMMARY_SYSTEM, prompt }, Summary);
  deps.records.add({
    kind: "summary",
    title: `Conversation up to message ${last.id}`,
    text: data.summary,
    source: String(last.id),
    tags: ["summary"],
  });
  return { summarized: span.length, upTo: last.id };
}

const SPAN_LIMIT = 60_000;

export function renderSpan(messages: Message[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const t = messageText(m).trim();
    if (t) lines.push(`${m.role === "user" ? "User" : "fio"}: ${t}`);
    for (const p of m.parts) if (p.type === "tool_call") lines.push(`fio called ${p.name}`);
  }
  const out = lines.join("\n");
  return out.length > SPAN_LIMIT ? `${out.slice(0, SPAN_LIMIT)}\n(truncated)` : out;
}
