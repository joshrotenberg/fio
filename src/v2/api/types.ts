// Records and ops the UI uses, shaped after regia's op contract.
//
// regia speaks EDN: a request is `{:op :task/list :input {...}}` and a reply
// carries a value or an error. Here the same shapes are plain JSON. In M2
// these types are meant to be generated from regia's Malli schemas; until
// then they are written by hand and kept small.

export type Provider = "claude" | "codex";
export type Actor = Provider | "you";

export type StreamState = "moving" | "needs-you" | "idle" | "paused";

export interface Stream {
  id: string;
  name: string;
  goal: string;
  state: StreamState;
  priority: number;
}

export type TaskStatus = "needs-you" | "review" | "running" | "scheduled" | "done";

export interface Task {
  id: string;
  stream: string;
  title: string;
  status: TaskStatus;
  actor: Actor;
  note: string;
  /** Set when the task is waiting on a decision. */
  decision?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  consequence: string;
}

export interface Decision {
  id: string;
  stream: string;
  question: string;
  context: string;
  options: DecisionOption[];
  recommended: string;
  chosen?: string;
}

export interface Worker {
  id: string;
  provider: Provider;
  place: string;
  state: "online" | "waiting" | "asleep";
  detail: string;
}

export type MessageKind = "user" | "agent" | "digest" | "check-in" | "op";

export interface Message {
  id: string;
  kind: MessageKind;
  at: string;
  text: string;
  /** Bulleted lines for digests. */
  items?: string[];
  /** For `op` messages: the op that ran, as regia would print it. */
  op?: string;
  actor?: Actor;
  /** A decision the person can answer inline. */
  decision?: string;
}

export interface ContextEntry {
  text: string;
  by: Actor;
}

export interface ContextSection {
  name: string;
  meta: string;
  entries: ContextEntry[];
}

export interface StreamContext {
  stream: string;
  rev: number;
  readers: Actor[];
  sections: ContextSection[];
}

/** Every op the UI calls, with its input and output types. */
export interface Ops {
  "stream/list": { input: Record<string, never>; output: Stream[] };
  "task/list": { input: { stream?: string }; output: Task[] };
  "decision/get": { input: { id: string }; output: Decision };
  "decision/decide": { input: { id: string; option: string }; output: Decision };
  "worker/list": { input: Record<string, never>; output: Worker[] };
  "message/list": { input: Record<string, never>; output: Message[] };
  "message/send": { input: { text: string }; output: Message[] };
  "context/get": { input: { stream: string }; output: StreamContext };
}

export type OpName = keyof Ops;

export interface OpRequest<K extends OpName = OpName> {
  op: K;
  input: Ops[K]["input"];
}

export type OpReply<K extends OpName> =
  | { ok: true; value: Ops[K]["output"] }
  | { ok: false; error: { type: string; message: string } };

/** Anything that can carry a request to regia and bring a reply back. */
export interface Transport {
  send<K extends OpName>(req: OpRequest<K>): Promise<OpReply<K>>;
}
