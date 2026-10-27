import type { ChatRequest, Message } from "../../shared/schema.ts";

export type ChatRow = {
  message: Message;
  failure?: { cause: string; count: number; request?: ChatRequest };
};

/** Presentation only: persisted messages and the model's history stay complete. */
export function chatRows(messages: Message[]): ChatRow[] {
  const rows: ChatRow[] = [];
  let request: ChatRequest | undefined;
  for (const message of messages) {
    if (
      message.role === "user" &&
      message.parts.some((p) => p.type === "text" || p.type === "image" || p.type === "document")
    ) {
      const attachments = message.parts.flatMap((p) =>
        p.type === "image" || p.type === "document" ? [p.id] : [],
      );
      request = {
        text: message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
        ...(message.reply_to ? { reply_to: message.reply_to } : {}),
        ...(message.context ? { context: message.context } : {}),
        ...(attachments.length ? { attachments } : {}),
      };
    }
    const last = message.parts.at(-1);
    // Read the old persisted note too, so existing failures gain Retry after upgrading.
    const match =
      last?.type === "text" && last.text.match(/(?:^|\n\n)\(the turn failed: ([\s\S]*)\)$/);
    const cause =
      message.role === "assistant" && last?.type === "text"
        ? (last.turn_error ?? (match ? match[1] : undefined))
        : undefined;
    if (cause === undefined) {
      rows.push({ message });
      continue;
    }
    const parts = message.parts.slice(0, -1);
    const partial = match && last?.type === "text" ? last.text.slice(0, match.index) : "";
    if (partial) parts.push({ type: "text", text: partial });
    const row: ChatRow = {
      message: { ...message, parts },
      failure: { cause, count: 1, request },
    };
    const tail = rows.at(-1);
    const prior = tail?.message.role === "user" ? rows.at(-2) : tail;
    if (
      !parts.length &&
      prior?.failure &&
      !prior.message.parts.length &&
      prior.failure.cause === cause &&
      JSON.stringify(prior.failure.request) === JSON.stringify(request)
    ) {
      if (tail?.message.role === "user") rows.pop();
      prior.failure.count++;
      continue;
    }
    rows.push(row);
  }
  return rows;
}
