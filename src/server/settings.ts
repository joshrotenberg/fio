import type { DatabaseSync } from "node:sqlite";
import {
  defaultSettings,
  RepoOverrides,
  RepoSettings,
  type RepoSettingsView,
  resolveSettings,
  SETTING_KEYS,
  SETTING_SPECS,
  type SettingChange,
  type SettingKey,
} from "../shared/settings.ts";
import type { RecordStore } from "./records.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repo_settings (
  repo TEXT PRIMARY KEY COLLATE NOCASE,
  settings TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_setting_changes (
  repo TEXT NOT NULL,
  key TEXT NOT NULL,
  "from" TEXT,
  "to" TEXT,
  by TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS repo_setting_changes_at ON repo_setting_changes (at);
`;

/**
 * Per-repo rules, one row per repo holding only what differs from the defaults. A repo with no
 * row uses the defaults for its visibility. Every change is logged with who made it, shown in
 * the watch log, and kept as a record so the capo can find it.
 */
export class RepoSettingsStore {
  private db: DatabaseSync;
  private records: RecordStore | undefined;

  constructor(db: DatabaseSync, o: { records?: RecordStore } = {}) {
    this.db = db;
    this.records = o.records;
    this.db.exec(SCHEMA);
  }

  overrides(repo: string): RepoOverrides {
    const row = this.db.prepare("SELECT settings FROM repo_settings WHERE repo = ?").get(repo) as
      | { settings: string }
      | undefined;
    if (!row) return {};
    let stored: Record<string, unknown> = {};
    try {
      stored = JSON.parse(row.settings) as Record<string, unknown>;
    } catch {}
    // Key by key, so one value an older version wrote does not drop the others.
    const out: RepoOverrides = {};
    for (const key of SETTING_KEYS) {
      const v = RepoSettings.shape[key].safeParse(stored[key]);
      if (stored[key] !== undefined && v.success) Object.assign(out, { [key]: v.data });
    }
    return out;
  }

  resolved(repo: string, isPrivate: boolean): RepoSettings {
    return resolveSettings(this.overrides(repo), isPrivate);
  }

  view(repo: string, isPrivate: boolean): RepoSettingsView {
    const overrides = this.overrides(repo);
    return {
      repo,
      private: isPrivate,
      settings: resolveSettings(overrides, isPrivate),
      defaults: defaultSettings(isPrivate),
      overrides,
    };
  }

  /**
   * Set one key, or clear it back to the default with null. A value equal to the default is
   * stored as no override. Undefined when nothing changed.
   */
  set(
    repo: string,
    key: SettingKey,
    value: RepoSettings[SettingKey] | null,
    o: { private: boolean; by: SettingChange["by"] },
    now = Date.now(),
  ): SettingChange | undefined {
    const overrides = this.overrides(repo);
    const before = resolveSettings(overrides, o.private)[key];
    const next: RepoOverrides = { ...overrides };
    if (value === null || value === defaultSettings(o.private)[key]) delete next[key];
    else Object.assign(next, RepoOverrides.parse({ [key]: value }));
    const after = resolveSettings(next, o.private)[key];
    this.write(repo, next, now);
    if (before === after) return undefined;
    return this.log({ repo, key, from: String(before), to: String(after), by: o.by, at: now });
  }

  /** Back to the defaults; undefined when there was nothing to reset. */
  reset(repo: string, by: SettingChange["by"], now = Date.now()): SettingChange | undefined {
    const had = Object.keys(this.overrides(repo));
    if (!had.length) return undefined;
    this.db.prepare("DELETE FROM repo_settings WHERE repo = ?").run(repo);
    return this.log({ repo, key: "reset", from: had.join(", "), to: null, by, at: now });
  }

  /** The newest changes first. */
  changes(limit = 20): SettingChange[] {
    return this.db
      .prepare(
        `SELECT repo, key, "from", "to", by, at FROM repo_setting_changes ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as SettingChange[];
  }

  private write(repo: string, overrides: RepoOverrides, now: number) {
    if (!Object.keys(overrides).length) {
      this.db.prepare("DELETE FROM repo_settings WHERE repo = ?").run(repo);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO repo_settings (repo, settings, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`,
      )
      .run(repo, JSON.stringify(overrides), now);
  }

  private log(c: SettingChange): SettingChange {
    this.db
      .prepare(
        `INSERT INTO repo_setting_changes (repo, key, "from", "to", by, at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(c.repo, c.key, c.from, c.to, c.by, c.at);
    this.records?.add(
      {
        kind: "note",
        project: c.repo,
        title: `Settings: ${settingChangeLine(c)}`,
        text: `${settingChangeLine(c)}, ${c.by === "page" ? "on the settings page" : "from the chat"}.`,
        tags: ["settings"],
        source: `settings:${c.repo}`,
      },
      c.at,
    );
    return c;
  }
}

/** "snodo merge: auto to ask", or "snodo reset to defaults (merge, fix)". */
export function settingChangeLine(c: SettingChange): string {
  if (c.key === "reset") return `${c.repo} reset to defaults (${c.from ?? ""})`;
  const label = SETTING_SPECS.find((s) => s.key === c.key)?.label ?? c.key;
  return `${c.repo} ${label.toLowerCase()}: ${c.from} to ${c.to}`;
}
