import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";

/**
 * A global pause of fio's automatic work. While paused, watch passes queue nothing and workers
 * claim nothing; running jobs finish, the chat answers, and writes the person confirms still
 * run. The pause is stored, so it survives restarts and deploys, and an optional end time
 * resumes it on its own.
 */

export type PauseState = {
  paused: boolean;
  since: number | null;
  /** When it resumes on its own; null until someone resumes it. */
  until: number | null;
  reason: string;
  by: string;
};

export type PauseLogEntry = {
  at: number;
  action: "pause" | "resume";
  reason: string;
  until: number | null;
  by: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pause (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  paused_at INTEGER NOT NULL,
  until INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS pause_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  until INTEGER,
  by TEXT NOT NULL DEFAULT ''
);
`;

const RUNNING: PauseState = { paused: false, since: null, until: null, reason: "", by: "" };

export class Pause {
  private db: DatabaseSync;
  /** "changed" fires with the new state on pause and on resume, including an expiry. */
  readonly events = new EventEmitter();

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(SCHEMA);
  }

  /** The current state; a pause whose end time has passed is resumed here. */
  state(now = Date.now()): PauseState {
    const row = this.db.prepare("SELECT * FROM pause WHERE id = 1").get() as
      | { paused_at: number; until: number | null; reason: string; by: string }
      | undefined;
    if (!row) return RUNNING;
    if (row.until !== null && row.until <= now) {
      this.clear("time is up", "fio", now);
      return RUNNING;
    }
    return { paused: true, since: row.paused_at, until: row.until, reason: row.reason, by: row.by };
  }

  paused(now = Date.now()): boolean {
    return this.state(now).paused;
  }

  /** Pause, or change the end time and reason of a pause already on (keeping its start). */
  pause(o: { until?: number | null; reason?: string; by?: string } = {}, now = Date.now()) {
    const until = o.until ?? null;
    if (until !== null && until <= now) throw new Error("the end of a pause must be in the future");
    const before = this.state(now);
    this.db
      .prepare(
        `INSERT INTO pause (id, paused_at, until, reason, by) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET until = excluded.until, reason = excluded.reason, by = excluded.by`,
      )
      .run(before.since ?? now, until, o.reason ?? "", o.by ?? "");
    this.log("pause", o.reason ?? "", until, o.by ?? "", now);
    const state = this.state(now);
    this.events.emit("changed", state);
    return state;
  }

  resume(by = "", now = Date.now()): PauseState {
    if (this.state(now).paused) this.clear("", by, now);
    return RUNNING;
  }

  history(limit = 20): PauseLogEntry[] {
    return this.db
      .prepare(
        "SELECT at, action, reason, until, by FROM pause_log ORDER BY at DESC, id DESC LIMIT ?",
      )
      .all(limit) as unknown as PauseLogEntry[];
  }

  private clear(reason: string, by: string, now: number) {
    this.db.prepare("DELETE FROM pause WHERE id = 1").run();
    this.log("resume", reason, null, by, now);
    this.events.emit("changed", RUNNING);
  }

  private log(
    action: "pause" | "resume",
    reason: string,
    until: number | null,
    by: string,
    at: number,
  ) {
    this.db
      .prepare("INSERT INTO pause_log (at, action, reason, until, by) VALUES (?, ?, ?, ?, ?)")
      .run(at, action, reason, until, by);
  }
}
