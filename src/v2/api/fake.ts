// A transport that answers ops from in-memory sample data. It stands in for
// regia's service until M2. Handlers copy what they return, so callers can't
// mutate the store by accident.

import { type Db, sampleDb } from "./sample";
import type { Message, OpName, OpReply, OpRequest, Ops, Transport } from "./types";

type Handlers = { [K in OpName]: (input: Ops[K]["input"], db: Db) => Ops[K]["output"] };

class OpError extends Error {
  readonly type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

const clone = <T>(v: T): T => structuredClone(v);

function now(): string {
  return new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function findDecision(db: Db, id: string) {
  const d = db.decisions.find((x) => x.id === id);
  if (!d) throw new OpError("not-found", `no decision ${id}`);
  return d;
}

const handlers: Handlers = {
  "stream/list": (_i, db) => clone(db.streams),
  "task/list": (i, db) =>
    clone(i.stream ? db.tasks.filter((t) => t.stream === i.stream) : db.tasks),
  "decision/get": (i, db) => clone(findDecision(db, i.id)),
  "decision/decide": (i, db) => {
    const d = findDecision(db, i.id);
    const opt = d.options.find((o) => o.id === i.option);
    if (!opt) throw new OpError("invalid-input", `no option ${i.option} on ${i.id}`);
    d.chosen = opt.id;
    for (const t of db.tasks.filter((t) => t.decision === d.id)) {
      t.status = "done";
      t.note = `you chose: ${opt.label}`;
    }
    const s = db.streams.find((x) => x.id === d.stream);
    if (s && !db.tasks.some((t) => t.stream === s.id && t.status === "needs-you"))
      s.state = "moving";
    if (d.id === "d-mac" && opt.id === "yes") {
      const w = db.workers.find((x) => x.provider === "codex");
      if (w) Object.assign(w, { state: "online", detail: "running #434 review" });
    }
    db.messages.push({
      id: `m${db.messages.length + 1}`,
      kind: "agent",
      at: now(),
      actor: "claude",
      text: `Got it: ${opt.label}. ${opt.consequence}`,
    });
    return clone(d);
  },
  "worker/list": (_i, db) => clone(db.workers),
  "message/list": (_i, db) => clone(db.messages),
  "message/send": (i, db) => {
    const text = i.text.trim();
    if (!text) throw new OpError("invalid-input", "empty message");
    const at = now();
    const added: Message[] = [
      { id: `m${db.messages.length + 1}`, kind: "user", at, text },
      {
        id: `m${db.messages.length + 2}`,
        kind: "agent",
        at,
        actor: "claude",
        text: "Noted. In this prototype I only echo; with regia behind me this becomes a plan and tasks.",
      },
    ];
    db.messages.push(...added);
    return clone(added);
  },
  "context/get": (i, db) => {
    const c = db.contexts.find((x) => x.stream === i.stream);
    if (!c) throw new OpError("not-found", `no context for ${i.stream}`);
    return clone(c);
  },
};

export function fakeTransport(db: Db = sampleDb(), latencyMs = 120): Transport {
  return {
    async send<K extends OpName>(req: OpRequest<K>): Promise<OpReply<K>> {
      if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
      const handler = handlers[req.op] as unknown as
        | ((input: Ops[K]["input"], db: Db) => Ops[K]["output"])
        | undefined;
      if (!handler)
        return {
          ok: false,
          error: { type: "unknown-op", message: `unknown op ${String(req.op)}` },
        };
      try {
        return { ok: true, value: handler(req.input, db) };
      } catch (e) {
        if (e instanceof OpError) return { ok: false, error: { type: e.type, message: e.message } };
        throw e;
      }
    },
  };
}
