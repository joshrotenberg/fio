import type { Attachment } from "../../../shared/attachments.ts";
import type { ChatEvent, ChatRequest, Message, Reaction } from "../../../shared/schema.ts";
import { AuthError, json, req } from "./http.ts";

/** Uploads, the conversation, reactions, and the turn stream. */
export const chatApi = {
  upload: (file: File) => {
    const body = new FormData();
    body.append("file", file);
    return req<{ attachment: Attachment }>("/api/uploads", { method: "POST", body });
  },
  messages: (before?: number) =>
    req<{ messages: Message[] }>(`/api/messages?limit=200${before ? `&before=${before}` : ""}`),
  react: (id: number, reaction: Reaction | null) =>
    req<Message>(`/api/messages/${id}/reaction`, json("POST", { reaction })),
};

/** Send one message, optionally a reply, and receive the turn's events until done. */
/** The chat already has a turn in progress; attach to it instead of starting another. */
export class TurnRunning extends Error {}

/** A non-HTTP failure: the connection dropped (a phone locking, a tab in the background). */
export class Dropped extends Error {}

async function readEvents(res: Response, onEvent: (e: ChatEvent) => void): Promise<void> {
  if (!res.body) throw new Dropped("no response body");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    let chunk: ReadableStreamReadResult<string>;
    try {
      chunk = await reader.read();
    } catch (e) {
      throw new Dropped(e instanceof Error ? e.message : String(e));
    }
    if (chunk.done) throw new Dropped("the stream ended before the turn did");
    buf += chunk.value;
    let i = buf.indexOf("\n\n");
    while (i >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "";
      if (event === "done") return;
      if (event && event !== "ping" && data) onEvent(JSON.parse(data) as ChatEvent);
      i = buf.indexOf("\n\n");
    }
  }
}

async function open(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, { credentials: "same-origin", ...init });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new Dropped(e instanceof Error ? e.message : String(e));
  }
}

/** Start a turn and receive its events until it is done. */
export async function streamChat(
  input: ChatRequest,
  onEvent: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await open("/api/chat", { ...json("POST", input), signal });
  if (res.status === 401) throw new AuthError("unauthorized");
  if (res.status === 409) throw new TurnRunning("A reply is still being written.");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  await readEvents(res, onEvent);
}

/**
 * Attach to the turn in progress and receive all of its events from the first. Resolves
 * false when there is no turn running.
 */
export async function attachChat(
  onEvent: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await open("/api/chat/stream", { signal });
  if (res.status === 401) throw new AuthError("unauthorized");
  if (res.status === 204) return false;
  if (!res.ok) throw new Dropped(`HTTP ${res.status}`);
  await readEvents(res, onEvent);
  return true;
}

export const stopChat = () =>
  fetch("/api/chat/stop", { method: "POST", credentials: "same-origin" });
