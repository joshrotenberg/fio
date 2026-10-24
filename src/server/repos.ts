import type { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repos (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  added_at INTEGER NOT NULL
);
`;

/**
 * The repos fio manages, as owner/name. The table is seeded once, when it is created, so a
 * repo removed from the chat stays removed across restarts. Changes come from confirmed
 * add_repo and remove_repo actions.
 */
export class RepoList {
  private db: DatabaseSync;

  constructor(db: DatabaseSync, seed: string[] = [], now = Date.now()) {
    this.db = db;
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repos'")
      .get();
    this.db.exec(SCHEMA);
    if (!exists) for (const r of seed) this.add(r, now);
  }

  /** In the order they were added. */
  list(): string[] {
    return (
      this.db.prepare("SELECT name FROM repos ORDER BY added_at, rowid").all() as { name: string }[]
    ).map((r) => r.name);
  }

  has(name: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM repos WHERE name = ?").get(name);
  }

  /** False when it was already there. */
  add(name: string, now = Date.now()): boolean {
    return (
      this.db.prepare("INSERT OR IGNORE INTO repos (name, added_at) VALUES (?, ?)").run(name, now)
        .changes === 1
    );
  }

  /** False when it was not there. */
  remove(name: string): boolean {
    return this.db.prepare("DELETE FROM repos WHERE name = ?").run(name).changes === 1;
  }
}
