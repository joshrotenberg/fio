import { DatabaseSync } from "node:sqlite";
import {
  estimateTokens,
  type ItemContext,
  type Message,
  type Part,
  type Reaction,
  type Role,
} from "../shared/schema.ts";
import { tagsFor } from "./tags.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL,
  parts TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reply_to INTEGER,
  context TEXT,
  reaction TEXT,
  created_at INTEGER NOT NULL
);
`;

type Row = {
  id: number;
  role: string;
  parts: string;
  provider: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reply_to: number | null;
  context: string | null;
  reaction: string | null;
  created_at: number;
};

export type MessageMeta = {
  provider?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  reply_to?: number;
  context?: ItemContext;
};

/** The one conversation. Messages are append-only; only a reaction changes afterwards. */
export class Store {
  /** Shared with JobStore and the records index, which live in the same file. */
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL");
    // With WAL, NORMAL syncs at checkpoints instead of on every commit: the database stays
    // consistent after a crash, and a power loss can lose only the last commits.
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.db.exec(SCHEMA);
    const cols = this.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "reply_to"))
      this.db.exec("ALTER TABLE messages ADD COLUMN reply_to INTEGER");
    if (!cols.some((c) => c.name === "context"))
      this.db.exec("ALTER TABLE messages ADD COLUMN context TEXT");
    if (!cols.some((c) => c.name === "reaction"))
      this.db.exec("ALTER TABLE messages ADD COLUMN reaction TEXT");
  }

  add(role: Role, parts: Part[], meta: MessageMeta = {}, now = Date.now()): Message {
    const res = this.db
      .prepare(
        `INSERT INTO messages
           (role, parts, provider, model, input_tokens, output_tokens, reply_to, context, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        role,
        JSON.stringify(parts),
        meta.provider ?? null,
        meta.model ?? null,
        meta.input_tokens ?? null,
        meta.output_tokens ?? null,
        meta.reply_to ?? null,
        meta.context ? JSON.stringify(meta.context) : null,
        now,
      );
    const m = this.get(Number(res.lastInsertRowid));
    if (!m) throw new Error("insert failed");
    return m;
  }

  get(id: number): Message | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return row ? fromRow(row, this.db) : undefined;
  }

  /** Set or clear a message's reaction. Undefined when there is no such message. */
  react(id: number, reaction: Reaction | null): Message | undefined {
    this.db.prepare("UPDATE messages SET reaction = ? WHERE id = ?").run(reaction, id);
    return this.get(id);
  }

  /** The newest messages, oldest first. `before` pages backwards. */
  list(o: { limit?: number; before?: number } = {}): Message[] {
    const limit = o.limit ?? 100;
    const rows = (
      o.before
        ? this.db
            .prepare("SELECT * FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?")
            .all(o.before, limit)
        : this.db.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT ?").all(limit)
    ) as Row[];
    return rows.reverse().map((r) => fromRow(r, this.db));
  }

  /**
   * The newest messages that fit a token budget, oldest first, starting on a user message
   * with text so the model never sees a tool result without its call.
   */
  context(budget: number): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 2000")
      .all() as Row[];
    const picked: Message[] = [];
    let used = 0;
    for (const row of rows) {
      const m = fromRow(row, this.db);
      used += estimateTokens(row.parts + (row.context ?? "")) + attachmentTokens(m.parts);
      if (used > budget && picked.length) break;
      picked.push(m);
    }
    picked.reverse();
    const start = picked.findIndex(
      (m) => m.role === "user" && m.parts.some((p) => p.type === "text"),
    );
    return start > 0 ? picked.slice(start) : picked;
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
    return row.n;
  }

  /** Messages older than the context window: those a summary has to carry. */
  beforeContext(budget: number): Message[] {
    const first = this.context(budget)[0];
    if (!first) return [];
    return (
      this.db.prepare("SELECT * FROM messages WHERE id < ? ORDER BY id").all(first.id) as Row[]
    ).map((r) => fromRow(r, this.db));
  }

  /** Messages in an id range, oldest first, for the summarizer. */
  range(afterId: number, upToId: number): Message[] {
    return (
      this.db
        .prepare("SELECT * FROM messages WHERE id > ? AND id <= ? ORDER BY id")
        .all(afterId, upToId) as Row[]
    ).map((r) => fromRow(r, this.db));
  }

  /** Estimated tokens in the whole conversation, for the context panel. */
  contextTokens(): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(LENGTH(parts) + COALESCE(LENGTH(context), 0)), 0) AS n FROM messages",
      )
      .get() as { n: number };
    const attachments = this.db.prepare("SELECT parts FROM messages").all() as { parts: string }[];
    return (
      estimateTokens(" ".repeat(row.n)) +
      attachments.reduce((sum, r) => sum + attachmentTokens(JSON.parse(r.parts) as Part[]), 0)
    );
  }

  close() {
    this.db.close();
  }
}

/** Text bytes approximate tokens; image token use varies with the model and dimensions. */
function attachmentTokens(parts: Part[]): number {
  return parts.reduce(
    (sum, p) =>
      sum + (p.type === "document" ? Math.ceil(p.bytes / 4) : p.type === "image" ? 2048 : 0),
    0,
  );
}

function fromRow(r: Row, db: DatabaseSync): Message {
  return {
    tags: tagsFor(db, `message:${r.id}`),
    id: r.id,
    role: r.role as Role,
    parts: JSON.parse(r.parts) as Part[],
    provider: r.provider,
    model: r.model,
    input_tokens: r.input_tokens,
    output_tokens: r.output_tokens,
    reply_to: r.reply_to,
    ...(r.context ? { context: JSON.parse(r.context) as ItemContext } : {}),
    reaction: r.reaction as Reaction | null,
    created_at: r.created_at,
  };
}
