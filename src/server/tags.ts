import type { DatabaseSync } from "node:sqlite";
import type { Dashboard } from "../shared/schema.ts";
import type { Tag, TaggedItem, TagHit, TagNeighbor } from "../shared/tags.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tags (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tag_aliases (
  alias TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tag_alias_name ON tag_aliases(name);
CREATE TABLE IF NOT EXISTS tag_items (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  url TEXT,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  topic_revision INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE TABLE IF NOT EXISTS item_tags (
  item TEXT NOT NULL,
  tag TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY(item, tag, origin)
);
CREATE INDEX IF NOT EXISTS item_tags_tag ON item_tags(tag, item);
CREATE TABLE IF NOT EXISTS tag_relations (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  relation TEXT NOT NULL,
  PRIMARY KEY(a, b)
);
CREATE TABLE IF NOT EXISTS tag_ingest (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  payload TEXT
);
CREATE TABLE IF NOT EXISTS tag_migrations (source TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS tag_merge_proposals (
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY(source, target)
);
`;

// Capture writes in the same transaction as their source, including writes outside the API.
// Only semantic changes enqueue work; a job heartbeat never calls a model.
const SOURCES = [
  {
    table: "records",
    kind: "record",
    columns: ["id", "kind", "project", "title", "text", "tags", "source", "updated_at"],
  },
  {
    table: "messages",
    kind: "message",
    columns: ["id", "role", "parts", "provider", "model", "context", "created_at"],
  },
  {
    table: "jobs",
    kind: "job",
    columns: [
      "id",
      "project",
      "kind",
      "input",
      "harness",
      "result",
      "error",
      "created_at",
      "finished_at",
    ],
  },
  {
    table: "work",
    kind: "work",
    columns: ["id", "repo", "action", "title", "reason", "url", "harness", "updated_at"],
  },
  {
    table: "pending_actions",
    kind: "action",
    columns: ["id", "kind", "input", "summary", "created_at", "resolved_at"],
  },
] as const;

type Raw = Record<string, unknown>;
type Indexed = Omit<TaggedItem, "tags"> & { deterministic: string[]; supplied: string[] };
export type TopicItem = TaggedItem & { revision: number; attempts: number };

function parse(value: unknown): Raw {
  if (typeof value !== "string") return {};
  try {
    return JSON.parse(value) as Raw;
  } catch {
    return {};
  }
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}
function normalize(name: string): string {
  const n = name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  if (!n || n.length > 4096 || /[\p{C}]/u.test(n))
    throw new Error("tag names must be 1 to 4096 printable characters");
  return n;
}

const indexes = new WeakMap<DatabaseSync, TagStore>();
/** Existing record readers also see canonical tags, without changing the legacy column. */
export function tagsFor(db: DatabaseSync, key: string): string[] | undefined {
  const index = indexes.get(db);
  if (!index) return undefined;
  index.flush();
  return index.itemTags(key);
}

export class TagStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(SCHEMA);
    for (const source of SOURCES) {
      if (
        !db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(source.table)
      )
        continue;
      const payload = source.columns.map((c) => `'${c}', new.${c}`).join(", ");
      const capture = `INSERT OR REPLACE INTO tag_ingest(key, source, payload)
        VALUES ('${source.kind}:' || new.id, '${source.kind}', json_object(${payload}));`;
      db.exec(`CREATE TRIGGER IF NOT EXISTS tags_${source.table}_ai AFTER INSERT ON ${source.table} BEGIN ${capture} END;
        CREATE TRIGGER IF NOT EXISTS tags_${source.table}_au AFTER UPDATE OF ${source.columns.join(",")} ON ${source.table}
        WHEN ${source.columns.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")}
        BEGIN ${capture} END;
        CREATE TRIGGER IF NOT EXISTS tags_${source.table}_ad AFTER DELETE ON ${source.table} BEGIN
          INSERT OR REPLACE INTO tag_ingest(key, source, payload) VALUES ('${source.kind}:' || old.id, '${source.kind}', NULL);
        END;`);
      if (!db.prepare("SELECT 1 FROM tag_migrations WHERE source = ?").get(source.table)) {
        db.exec(`INSERT OR IGNORE INTO tag_ingest(key, source, payload)
          SELECT '${source.kind}:' || id, '${source.kind}', json_object(${source.columns.map((c) => `'${c}', ${c}`).join(", ")}) FROM ${source.table};`);
        db.prepare("INSERT INTO tag_migrations(source) VALUES (?)").run(source.table);
      }
    }
    indexes.set(db, this);
    this.flush();
  }

  /** Drain durable change capture. No network or model work happens on this path. */
  flush() {
    const rows = this.db.prepare("SELECT * FROM tag_ingest").all() as {
      key: string;
      source: string;
      payload: string | null;
    }[];
    if (!rows.length) return;
    this.transaction(() => {
      for (const row of rows) {
        if (row.payload === null) this.remove(row.key);
        else this.put(this.fromSource(row.key, row.source, JSON.parse(row.payload) as Raw));
        this.db.prepare("DELETE FROM tag_ingest WHERE key = ?").run(row.key);
      }
    });
  }

  private fromSource(key: string, source: string, r: Raw): Indexed {
    const input = parse(r.input);
    const result = parse(r.result);
    const project = String(r.project ?? r.repo ?? input.repo ?? "");
    const kind = source === "record" ? String(r.kind) : source;
    const deterministic = [`kind:${kind}`];
    if (project) deterministic.push(`repo:${project}`);
    if (r.kind && source !== "record") deterministic.push(`kind:${r.kind}`);
    if (r.action) deterministic.push(`kind:${r.action}`);
    if (r.harness) deterministic.push(`harness:${r.harness}`);
    const profile = input.profile as Raw | undefined;
    if (profile?.tier) deterministic.push(`tier:${profile.tier}`);
    if (r.model) deterministic.push(`model:${r.model}`);
    const files = strings((result.artifacts as Raw | undefined)?.files);
    for (const file of files.slice(0, 200)) {
      deterministic.push(`file:${file}`);
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++)
        deterministic.push(`dir:${parts.slice(0, i).join("/")}`);
    }
    if (
      source === "record" &&
      r.kind === "job_report" &&
      typeof r.source === "string" &&
      r.source.startsWith("job:")
    ) {
      const job = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(r.source.slice(4)) as
        | Raw
        | undefined;
      if (job)
        deterministic.push(
          ...this.fromSource(r.source, "job", job).deterministic.filter(
            (name) => !name.startsWith("kind:"),
          ),
        );
    }
    const text =
      source === "message"
        ? JSON.stringify({ parts: parseArray(r.parts), context: parse(r.context) })
        : source === "job" || source === "action"
          ? JSON.stringify({ input, result, error: r.error, summary: r.summary })
          : String(r.text ?? r.reason ?? "");
    return {
      key,
      kind,
      project,
      title: String(r.title ?? r.summary ?? `${r.kind ?? r.role ?? source} ${r.id}`),
      text,
      url: typeof r.url === "string" ? r.url : null,
      updated_at: Number(r.updated_at ?? r.finished_at ?? r.resolved_at ?? r.created_at),
      deterministic,
      supplied: strings(parseArray(r.tags)),
    };
  }

  /** Mirrors retain closed items after they leave the bounded GitHub dashboard. */
  /**
   * Mirror the dashboard's open issues and PRs into the index. Runs on every dashboard fetch,
   * on the request path, so it must stay cheap: items GitHub has not updated since the last
   * mirror are skipped, and the rest are written in one transaction (one commit, not one per
   * tag). Before this, a fetch with a few dozen PRs held the server for about 24 seconds.
   */
  mirror(dashboard: Dashboard) {
    this.transaction(() => this.mirrorRepos(dashboard));
  }

  private mirrorRepos(dashboard: Dashboard) {
    const seen = this.db.prepare("SELECT updated_at, title, text FROM tag_items WHERE key = ?");
    for (const repo of dashboard.repos) {
      const project = `${repo.owner}/${repo.name}`;
      for (const [kind, items] of [
        ["issue", repo.issues],
        ["pr", repo.pulls],
      ] as const) {
        for (const item of items) {
          const key = `${kind}:${project}#${item.number}`;
          const title = `${project}#${item.number}: ${item.title}`;
          const text = "body" in item ? item.body : item.title;
          const updated_at = Date.parse(item.updated_at);
          const before = seen.get(key) as
            | { updated_at: number; title: string; text: string }
            | undefined;
          // GitHub moves updated_at on any change (labels, commits, body), so an unmoved item
          // has nothing new to tag.
          if (
            before &&
            before.updated_at === updated_at &&
            before.title === title &&
            before.text === text
          )
            continue;
          const files = "files" in item ? item.files : [];
          this.put({
            key,
            kind,
            project,
            title,
            text,
            url: item.url,
            updated_at,
            supplied: [],
            deterministic: [
              `repo:${project}`,
              `kind:${kind}`,
              ...("release" in item && item.release ? ["kind:release"] : []),
              ...item.labels.map((x) => `label:${x}`),
              ...files.flatMap((f) => [
                `file:${f}`,
                ...f
                  .split("/")
                  .slice(0, -1)
                  .map(
                    (_, i) =>
                      `dir:${f
                        .split("/")
                        .slice(0, i + 1)
                        .join("/")}`,
                  ),
              ]),
            ],
          });
        }
      }
    }
  }

  private put(item: Indexed) {
    const previous = this.db.prepare("SELECT * FROM tag_items WHERE key = ?").get(item.key) as
      | TaggedItem
      | undefined;
    const changed =
      !previous ||
      ["kind", "project", "title", "text", "url"].some(
        (k) => previous[k as keyof TaggedItem] !== item[k as keyof Indexed],
      );
    this.db
      .prepare(`INSERT INTO tag_items(key, kind, project, title, text, url, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
      kind=excluded.kind, project=excluded.project, title=excluded.title, text=excluded.text,
      url=excluded.url, updated_at=excluded.updated_at, revision=revision+?,
      attempts=CASE WHEN ? THEN 0 ELSE attempts END, retry_at=CASE WHEN ? THEN 0 ELSE retry_at END`)
      .run(
        item.key,
        item.kind,
        item.project,
        item.title,
        item.text,
        item.url,
        item.updated_at,
        changed ? 1 : 0,
        changed ? 1 : 0,
        changed ? 1 : 0,
      );
    this.replace(item.key, item.deterministic, "source");
    this.replace(item.key, item.supplied, "supplied");
  }

  private remove(key: string) {
    this.db.prepare("DELETE FROM item_tags WHERE item = ?").run(key);
    this.db.prepare("DELETE FROM tag_items WHERE key = ?").run(key);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT tag_write");
    try {
      const result = fn();
      this.db.exec("RELEASE tag_write");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK TO tag_write; RELEASE tag_write");
      throw e;
    }
  }

  resolve(name: string): string | undefined {
    return (
      this.db.prepare("SELECT name FROM tag_aliases WHERE alias = ?").get(normalize(name)) as
        | { name: string }
        | undefined
    )?.name;
  }

  define(name: string, aliases: string[] = [], description = ""): string {
    const normalized = normalize(name);
    const canonical = this.resolve(normalized) ?? normalized;
    const names = [normalized, ...aliases.map(normalize)];
    for (const alias of names) {
      const existing = this.resolve(alias);
      if (existing && existing !== canonical)
        throw new Error(`${alias} belongs to ${existing}; merge tags first`);
    }
    this.db
      .prepare("INSERT OR IGNORE INTO tags(name, description) VALUES (?, ?)")
      .run(canonical, description);
    if (description)
      this.db.prepare("UPDATE tags SET description = ? WHERE name = ?").run(description, canonical);
    for (const alias of names)
      this.db
        .prepare("INSERT OR IGNORE INTO tag_aliases(alias, name) VALUES (?, ?)")
        .run(alias, canonical);
    return canonical;
  }

  itemTags(key: string): string[] {
    return (
      this.db
        .prepare("SELECT DISTINCT tag FROM item_tags WHERE item = ? ORDER BY tag")
        .all(key) as { tag: string }[]
    ).map((r) => r.tag);
  }

  private replace(key: string, names: string[], origin: string) {
    const valid = names.filter((name) => {
      try {
        normalize(name);
        return true;
      } catch {
        // Bad legacy input cannot poison the durable queue and block unrelated writes.
        if (origin === "source" || origin === "supplied") return false;
        throw new Error(`invalid topic tag ${name}`);
      }
    });
    const canonical = [...new Set(valid.map((name) => this.define(name)))];
    this.db.prepare("DELETE FROM item_tags WHERE item = ? AND origin = ?").run(key, origin);
    for (const tag of canonical)
      this.db.prepare("INSERT OR IGNORE INTO item_tags VALUES (?, ?, ?)").run(key, tag, origin);
  }

  tagItem(key: string, names: string[]) {
    this.flush();
    if (!this.db.prepare("SELECT 1 FROM tag_items WHERE key = ?").get(key))
      throw new Error(`no item ${key}`);
    this.transaction(() => {
      for (const name of names)
        this.db
          .prepare("INSERT OR IGNORE INTO item_tags VALUES (?, ?, 'manual')")
          .run(key, this.define(name));
    });
    return this.itemTags(key);
  }

  list(): Tag[] {
    this.flush();
    return (
      this.db
        .prepare(`SELECT t.*, COUNT(DISTINCT it.item) AS items FROM tags t
      LEFT JOIN item_tags it ON it.tag=t.name GROUP BY t.name ORDER BY items DESC, t.name`)
        .all() as { name: string; description: string; items: number }[]
    ).map((r) => ({
      ...r,
      aliases: (
        this.db
          .prepare("SELECT alias FROM tag_aliases WHERE name = ? AND alias != ? ORDER BY alias")
          .all(r.name, r.name) as { alias: string }[]
      ).map((x) => x.alias),
    }));
  }

  neighbors(name: string): TagNeighbor[] {
    this.flush();
    const canonical = this.resolve(name);
    if (!canonical) return [];
    const related = new Map<string, TagNeighbor>();
    for (const r of this.db
      .prepare(`SELECT b.tag AS name, COUNT(DISTINCT a.item) AS weight
      FROM item_tags a JOIN item_tags b ON a.item=b.item WHERE a.tag=? AND b.tag!=? GROUP BY b.tag`)
      .all(canonical, canonical) as { name: string; weight: number }[])
      related.set(r.name, { ...r, relation: null });
    for (const r of this.db
      .prepare("SELECT * FROM tag_relations WHERE a = ? OR b = ?")
      .all(canonical, canonical) as { a: string; b: string; relation: string }[]) {
      const name = r.a === canonical ? r.b : r.a;
      related.set(name, {
        name,
        weight: (related.get(name)?.weight ?? 0) + 1,
        relation: r.relation,
      });
    }
    return [...related.values()].sort(
      (a, b) => b.weight - a.weight || a.name.localeCompare(b.name),
    );
  }

  relate(a: string, b: string, relation: string) {
    this.transaction(() => {
      const left = this.define(a);
      const right = this.define(b);
      if (left === right) throw new Error("a tag cannot relate to itself");
      this.db
        .prepare("INSERT OR REPLACE INTO tag_relations VALUES (?, ?, ?)")
        .run(left, right, relation);
    });
  }

  search(names: string[], expand = 0, limit = 50): TagHit[] {
    this.flush();
    if (!names.length) return [];
    const resolved = names.map((n) => this.resolve(n));
    // Unknown query terms cannot silently turn an intersection into a different query.
    if (resolved.some((n) => !n)) return [];
    const seeds = [...new Set(resolved as string[])];
    const weights = new Map(seeds.map((n) => [n, 1]));
    const distances = new Map(seeds.map((n) => [n, 0]));
    let frontier = seeds;
    for (let depth = 0; depth < Math.min(3, Math.max(0, expand)); depth++) {
      const next = new Set<string>();
      for (const name of frontier)
        for (const n of this.neighbors(name)) {
          const distance = distances.get(n.name);
          if (distance !== undefined && distance < depth + 1) continue;
          distances.set(n.name, depth + 1);
          weights.set(n.name, (weights.get(n.name) ?? 0) + n.weight / (depth + 2));
          next.add(n.name);
        }
      frontier = [...next];
    }
    const candidates = this.db
      .prepare(`SELECT DISTINCT i.* FROM tag_items i JOIN item_tags it ON i.key=it.item
      WHERE it.tag IN (${[...weights].map(() => "?").join(",")})`)
      .all(...weights.keys()) as Omit<TaggedItem, "tags">[];
    return candidates
      .map((item) => {
        const tags = this.itemTags(item.key);
        return {
          ...item,
          tags,
          matched: seeds.filter((n) => tags.includes(n)).length,
          score: tags.reduce((sum, n) => sum + (weights.get(n) ?? 0), 0),
        };
      })
      .filter((item) => expand > 0 || item.matched === seeds.length)
      .sort(
        (a, b) =>
          b.matched - a.matched ||
          b.score - a.score ||
          b.updated_at - a.updated_at ||
          a.key.localeCompare(b.key),
      )
      .slice(0, Math.min(200, Math.max(1, limit)));
  }

  /** Find canonical names or aliases mentioned in natural-language retrieval. */
  mentioned(text: string): string[] {
    const haystack = ` ${text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}:/._-]+/gu, " ")} `;
    return [
      ...new Set(
        (
          this.db.prepare("SELECT * FROM tag_aliases ORDER BY length(alias) DESC").all() as {
            alias: string;
            name: string;
          }[]
        )
          .filter((r) => haystack.includes(` ${r.alias} `))
          .map((r) => r.name),
      ),
    ].slice(0, 8);
  }

  merge(source: string, target: string) {
    this.flush();
    const a = this.resolve(source);
    const b = this.resolve(target);
    if (!a || !b) throw new Error("both tags must exist");
    if (a === b) return b;
    this.transaction(() => {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO item_tags SELECT item, ?, origin FROM item_tags WHERE tag = ?",
        )
        .run(b, a);
      this.db.prepare("DELETE FROM item_tags WHERE tag = ?").run(a);
      for (const r of this.db.prepare("SELECT * FROM tag_relations WHERE a=? OR b=?").all(a, a) as {
        a: string;
        b: string;
        relation: string;
      }[]) {
        const left = r.a === a ? b : r.a;
        const right = r.b === a ? b : r.b;
        if (left !== right)
          this.db
            .prepare("INSERT OR IGNORE INTO tag_relations VALUES (?, ?, ?)")
            .run(left, right, r.relation);
      }
      this.db.prepare("DELETE FROM tag_relations WHERE a=? OR b=?").run(a, a);
      this.db.prepare("UPDATE tag_aliases SET name = ? WHERE name = ?").run(b, a);
      this.db.prepare("DELETE FROM tags WHERE name = ?").run(a);
      this.db
        .prepare("DELETE FROM tag_merge_proposals WHERE source IN (?,?) OR target IN (?,?)")
        .run(a, b, a, b);
    });
    return b;
  }

  rename(name: string, next: string) {
    const old = this.resolve(name);
    if (!old) throw new Error(`no tag ${name}`);
    const n = normalize(next);
    if (old === n) return old;
    const other = this.resolve(n);
    if (other && other !== old) throw new Error(`${n} already exists; merge tags instead`);
    this.transaction(() => {
      const description = (
        this.db.prepare("SELECT description FROM tags WHERE name = ?").get(old) as {
          description: string;
        }
      ).description;
      if (other === old) this.db.prepare("DELETE FROM tag_aliases WHERE alias = ?").run(n);
      this.define(n, [], description);
      this.merge(old, n);
    });
    return n;
  }

  nextTopic(now = Date.now()): TopicItem | undefined {
    this.flush();
    const row = this.db
      .prepare(`SELECT * FROM tag_items WHERE revision > topic_revision AND retry_at <= ? AND attempts < 3
      ORDER BY updated_at, key LIMIT 1`)
      .get(now) as TopicItem | undefined;
    return row ? { ...row, tags: this.itemTags(row.key) } : undefined;
  }

  finishTopic(
    item: TopicItem,
    topics: { name: string; aliases: string[]; description: string }[],
    merges: { source: string; target: string; reason: string }[],
  ) {
    this.flush();
    this.transaction(() => {
      const row = this.db.prepare("SELECT revision FROM tag_items WHERE key = ?").get(item.key) as
        | { revision: number }
        | undefined;
      if (!row || row.revision !== item.revision) return;
      const names = topics.map((t) => this.define(t.name, t.aliases, t.description));
      this.replace(item.key, names, "topic");
      for (const m of merges) {
        const source = this.resolve(m.source);
        const target = this.resolve(m.target);
        if (source && target && source !== target)
          this.db
            .prepare("INSERT OR REPLACE INTO tag_merge_proposals VALUES (?, ?, ?)")
            .run(source, target, m.reason);
      }
      this.db
        .prepare(
          "UPDATE tag_items SET topic_revision = revision, attempts = 0, error = NULL WHERE key = ?",
        )
        .run(item.key);
    });
  }

  failTopic(item: TopicItem, error: string, now = Date.now()) {
    this.db
      .prepare(
        "UPDATE tag_items SET attempts = attempts + 1, retry_at = ?, error = ? WHERE key = ? AND revision = ?",
      )
      .run(now + 60_000 * 2 ** item.attempts, error, item.key, item.revision);
  }

  status() {
    this.flush();
    return this.db
      .prepare(`SELECT COUNT(*) AS pending, COALESCE(SUM(error IS NOT NULL),0) AS failed
      FROM tag_items WHERE revision > topic_revision`)
      .get() as { pending: number; failed: number };
  }

  retry(key?: string) {
    this.flush();
    return this.db
      .prepare(`UPDATE tag_items SET attempts=0, retry_at=0, error=NULL
      WHERE revision > topic_revision AND (? IS NULL OR key = ?)`)
      .run(key ?? null, key ?? null).changes;
  }

  failures() {
    this.flush();
    return this.db
      .prepare(
        "SELECT key, error, attempts, retry_at FROM tag_items WHERE revision > topic_revision AND error IS NOT NULL ORDER BY updated_at",
      )
      .all();
  }

  proposals() {
    return this.db.prepare("SELECT * FROM tag_merge_proposals ORDER BY source, target").all();
  }
}

function parseArray(value: unknown): unknown[] {
  if (typeof value !== "string") return [];
  try {
    const array: unknown = JSON.parse(value);
    return Array.isArray(array) ? array : [];
  } catch {
    return [];
  }
}
