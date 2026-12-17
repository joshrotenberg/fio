// The one seam between the UI and regia. Components call `call(op, input)`;
// which transport answers is decided here, once.
//
// - `fake` (default): in-memory sample data (M1).
// - `http`: POST each request to regia's service (M2). Set
//   VITE_REGIA_URL, and VITE_REGIA_TOKEN for its bearer credential.

import { fakeTransport } from "./fake";
import type { OpName, OpReply, OpRequest, Ops, Transport } from "./types";

export class RegiaError extends Error {
  readonly type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

export function httpTransport(baseUrl: string, token?: string): Transport {
  return {
    async send<K extends OpName>(req: OpRequest<K>): Promise<OpReply<K>> {
      // regia serves `POST /request` with one request per call (ADR 25). It
      // speaks EDN today; this assumes the JSON encoding planned for M2.
      const res = await fetch(`${baseUrl}/request`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(req),
      });
      if (!res.ok)
        return { ok: false, error: { type: "http", message: `${res.status} ${res.statusText}` } };
      return (await res.json()) as OpReply<K>;
    },
  };
}

type Listener = () => void;
const listeners = new Set<Listener>();

let transport: Transport = import.meta.env.VITE_REGIA_URL
  ? httpTransport(import.meta.env.VITE_REGIA_URL, import.meta.env.VITE_REGIA_TOKEN)
  : fakeTransport();

/** Swap the transport, for tests or a settings screen. */
export function setTransport(t: Transport): void {
  transport = t;
  notify();
}

/** Ops that change state. After one succeeds, subscribers refetch. In M2 a
 * regia event feed replaces this. */
const writes = new Set<OpName>(["decision/decide", "message/send"]);

export async function call<K extends OpName>(
  op: K,
  input: Ops[K]["input"],
): Promise<Ops[K]["output"]> {
  const reply = await transport.send({ op, input });
  if (!reply.ok) throw new RegiaError(reply.error.type, reply.error.message);
  if (writes.has(op)) notify();
  return reply.value;
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) fn();
}
