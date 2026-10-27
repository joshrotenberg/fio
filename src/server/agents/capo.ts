import { randomUUID } from "node:crypto";
import type { Attachment } from "../../shared/attachments.ts";

import {
  type ChatEvent,
  type ChatRequest,
  type Message,
  messageText,
  type Part,
  type Reaction,
} from "../../shared/schema.ts";
import type { Store } from "../db.ts";
import type { Provider, ProviderMessage } from "../providers/types.ts";
import { limitResult, type Tool } from "../tools.ts";
import type { UploadFiles } from "../uploads.ts";

export type CapoDeps = {
  provider: Provider;
  uploads?: UploadFiles;
  attachments?: Attachment[];
  tools: Tool[];
  store: Store;
  /** The system prompt for this turn, given the person's message so retrieval can use it. */
  system: (text: string) => Promise<string>;
  /** Estimated tokens of history to send. */
  contextBudget?: number;
  /** Tool rounds per user message before the capo is told to answer. */
  maxRounds?: number;
  /** For transports with native tool use: where they call back to run this turn's tools. */
  bridge?: { url: string; token: string };
  /** Native tool calls allowed per user message, where each round may run several. Default 3x maxRounds. */
  maxNativeCalls?: number;
  /** Milliseconds one model call may run before it is stopped. Default ten minutes. */
  streamTimeoutMs?: number;
  /**
   * Calls the bridge endpoint has run for this turn, appended as they start. The capo records
   * each one, matching the transport's own report of it, so an executed call is never lost
   * when the stream fails or is stopped before the report arrives.
   */
  executed?: ExecutedCall[];
};

export type ExecutedCall = {
  name: string;
  input: Record<string, unknown>;
  content: string;
  is_error: boolean;
  recorded?: boolean;
  /** Set while the call is still running; the capo waits for it before the final record. */
  pending?: Promise<void>;
};

const QUOTE_LIMIT = 300;
const REACTION_NOTES: Record<Reaction, string> = {
  "+1": "The person reacted to this reply with a thumbs up",
};
export const DEFAULT_MAX_ROUNDS = 8;
/** Native tool calls allowed per user message: each round may run several. */
export const nativeCallBudget = (maxRounds = DEFAULT_MAX_ROUNDS) => maxRounds * 3;

/**
 * The main agent. One user message in; the reply streams out as events while the store
 * records every message, including tool calls and their results, so the conversation is
 * complete on any device. A turn that fails or is stopped still ends in an assistant
 * message saying so, keeping whatever text streamed before it. A message that replies to
 * an earlier one records its id, and the model sees the quoted text ahead of it.
 */
export async function runCapo(
  deps: CapoDeps,
  input: string | ChatRequest,
  emit: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<Message> {
  const { provider, store } = deps;
  const { text, reply_to, context } = typeof input === "string" ? { text: input } : input;
  const user = store.add("user", [{ type: "text", text }, ...(deps.attachments ?? [])], {
    reply_to,
    context,
  });
  emit({ type: "user", message: user });
  // The text streamed so far in the current round, kept for the failure message.
  let partial = "";
  try {
    return await turn(deps, messageText(user), emit, signal, (t) => {
      partial = t;
    });
  } catch (e) {
    const cause = e instanceof Error ? e.message : String(e);
    const note = signal?.aborted
      ? "(stopped before the reply finished)"
      : `(the turn failed: ${cause})`;
    const failed = store.add(
      "assistant",
      [
        {
          type: "text",
          text: partial ? `${partial}\n\n${note}` : note,
          ...(!signal?.aborted ? { turn_error: cause } : {}),
        },
      ],
      {
        provider: provider.id,
        model: provider.model,
      },
    );
    emit({ type: "assistant", message: failed });
    return failed;
  }
}

async function turn(
  deps: CapoDeps,
  text: string,
  emit: (e: ChatEvent) => void,
  signal: AbortSignal | undefined,
  progress: (text: string) => void,
): Promise<Message> {
  const { provider, store } = deps;
  const tools = provider.capabilities.tools ? deps.tools : [];
  const byName = new Map(tools.map((t) => [t.spec.name, t]));
  const system = await deps.system(text);
  if (signal?.aborted) throw new Error("aborted");
  const maxRounds = deps.maxRounds ?? DEFAULT_MAX_ROUNDS;

  for (let round = 0; ; round++) {
    const history: ProviderMessage[] = await Promise.all(
      store.context(deps.contextBudget ?? 60_000).map(async (m) => ({
        role: m.role,
        parts: await Promise.all(
          withQuote(store, m).map(async (p) => {
            if (p.type !== "image" && p.type !== "document") return p;
            if (!deps.uploads) throw new Error("Uploads are not configured.");
            return { ...p, data: await deps.uploads.data(p) };
          }),
        ),
      })),
    );
    const parts: Part[] = [];
    let textBuf = "";
    // All text of this round, across tool calls, for the failure message.
    let roundText = "";
    progress("");
    let stop: "end" | "tool_calls" | "max_tokens" | "refusal" = "end";
    let usage = { input_tokens: 0, output_tokens: 0 };
    // A native transport runs its own tool cycles inside one stream, so the budget and the
    // deadline are enforced here by stopping the stream.
    const limit = new AbortController();
    const onAbort = () => limit.abort();
    signal?.addEventListener("abort", onAbort);
    // Cancelled while the prompt was prepared: the event has already fired.
    if (signal?.aborted) limit.abort();
    const timer = setTimeout(
      () => {
        limited = "ran past its time limit";
        limit.abort();
      },
      deps.streamTimeoutMs ?? 10 * 60_000,
    );
    let limited = "";
    let nativeCalls = 0;
    // Close the assistant message so far, then record a call and its result as the
    // conversation would have them, and carry on in a fresh message.
    const recordNative = (
      id: string,
      name: string,
      input: Record<string, unknown>,
      content: string,
      is_error: boolean,
    ) => {
      if (textBuf) parts.push({ type: "text", text: textBuf });
      textBuf = "";
      parts.push({ type: "tool_call", id, name, input });
      emit({ type: "tool_call", id, name, input });
      const partial = store.add("assistant", parts.splice(0), {
        provider: provider.id,
        model: provider.model,
      });
      emit({ type: "assistant", message: partial });
      store.add("user", [{ type: "tool_result", call_id: id, name, content, is_error }]);
      emit({
        type: "tool_result",
        call_id: id,
        name,
        is_error,
        summary: is_error ? content : `${content.length} chars`,
      });
    };
    const maxNative = deps.maxNativeCalls ?? nativeCallBudget(maxRounds);
    try {
      for await (const ev of provider.stream({
        system,
        messages: history,
        tools: round < maxRounds ? tools.map((t) => t.spec) : [],
        signal: limit.signal,
        bridge: deps.bridge,
      })) {
        if (limited && ev.type === "tool_done") continue;
        if (ev.type === "text") {
          textBuf += ev.text;
          roundText += ev.text;
          progress(roundText);
          emit(ev);
        } else if (ev.type === "tool_done") {
          // The transport ran it already: record call and result, unless the ledger did.
          const key = JSON.stringify(ev.input);
          const seen = deps.executed?.find(
            (x) =>
              !x.recorded && !x.pending && x.name === ev.name && JSON.stringify(x.input) === key,
          );
          if (seen) seen.recorded = true;
          recordNative(ev.id, ev.name, ev.input, ev.content, ev.is_error);
          // The bridge refuses calls past the budget; once one is reported, end the stream.
          if (++nativeCalls > maxNative) {
            limited = "used its tool-call budget";
            limit.abort();
          }
        } else if (ev.type === "tool_call") {
          if (textBuf) parts.push({ type: "text", text: textBuf });
          textBuf = "";
          parts.push({ type: "tool_call", id: ev.id, name: ev.name, input: ev.input });
          emit({ type: "tool_call", id: ev.id, name: ev.name, input: ev.input });
        } else {
          stop = ev.stop;
          usage = ev.usage;
        }
      }
    } finally {
      // Calls that ran but were never reported by the stream (it failed, or was stopped).
      // One still running finishes first, so its side effect has a record.
      await Promise.all((deps.executed ?? []).map((x) => x.pending));
      for (const x of deps.executed ?? []) {
        if (x.recorded) continue;
        x.recorded = true;
        recordNative(`cc-${randomUUID().slice(0, 8)}`, x.name, x.input, x.content, x.is_error);
      }
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (limited) textBuf += `${textBuf ? "\n\n" : ""}(stopped: the turn ${limited})`;
    // A provider may end the stream normally after an abort; treat that as a stop.
    if (signal?.aborted) throw new Error("aborted");
    if (textBuf) parts.push({ type: "text", text: textBuf });
    if (stop === "max_tokens")
      parts.push({ type: "text", text: "\n\n(reply cut off at the length limit)" });
    if (stop === "refusal") parts.push({ type: "text", text: "(the model declined to continue)" });
    const last = store.add("assistant", parts, {
      provider: provider.id,
      model: provider.model,
      ...usage,
    });
    emit({ type: "assistant", message: last });

    const calls = parts.filter(
      (p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call",
    );
    if (!calls.length || stop !== "tool_calls") return last;

    const results: Part[] = [];
    for (const call of calls) {
      const t = byName.get(call.name);
      let content: string;
      let is_error = false;
      try {
        if (!t) throw new Error(`unknown tool ${call.name}`);
        content = await t.run(call.input);
        content = limitResult(content);
      } catch (e) {
        content = e instanceof Error ? e.message : String(e);
        is_error = true;
      }
      results.push({ type: "tool_result", call_id: call.id, name: call.name, content, is_error });
      emit({
        type: "tool_result",
        call_id: call.id,
        name: call.name,
        is_error,
        summary: is_error ? content : `${content.length} chars`,
      });
    }
    store.add("user", results);
  }
}

/**
 * Put dashboard snapshots and reply quotes ahead of the text the model sees, so it knows
 * what "this" refers to even when the original item changes or leaves the context window.
 * A reaction on one of the capo's replies goes ahead of that reply as feedback.
 */
export function withQuote(store: Store, m: Message): Part[] {
  const quoted = m.reply_to ? store.get(m.reply_to) : undefined;
  const at = m.parts.findIndex((p) => p.type === "text");
  if (at < 0) return m.parts;
  let prefix = m.context ? `[Dashboard item: ${m.context.title}\n${m.context.text}]\n\n` : "";
  if (quoted) {
    let snippet = messageText(quoted).replace(/\s+/g, " ").trim();
    if (snippet.length > QUOTE_LIMIT) snippet = `${snippet.slice(0, QUOTE_LIMIT)}...`;
    const whose = quoted.role === "assistant" ? "your" : "my";
    prefix += `[Replying to ${whose} earlier message: "${snippet}"]\n\n`;
  }
  if (m.role === "assistant" && m.reaction) prefix += `[${REACTION_NOTES[m.reaction]}]\n\n`;
  if (!prefix) return m.parts;
  return m.parts.map((p, i) =>
    i === at && p.type === "text" ? { type: "text", text: prefix + p.text } : p,
  );
}
