import type { DatabaseSync } from "node:sqlite";
import type { Dashboard } from "../shared/schema.ts";
import type { RecordStore } from "./records.ts";

/**
 * A learned profile per repo (#133): what a job would otherwise rediscover, in fixed sections,
 * kept short. Every change is a revision that names where it came from (a seed, a job, a lane
 * roll, a hand edit, the hot files count). Lines written by hand are kept when a learned change
 * arrives, and only learned lines are trimmed or removed. The current text is also a `profile`
 * record, so search and pre-turn retrieval see it.
 */

export const PROFILE_SECTIONS = [
  "Commands",
  "Conventions",
  "Hot files",
  "Gotchas",
  "Toolchain",
] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

/** Learned lines kept per section; hand lines do not count against it. About 60 lines in all. */
const CAPS: Record<ProfileSection, number> = {
  Commands: 10,
  Conventions: 12,
  "Hot files": 8,
  Gotchas: 15,
  Toolchain: 6,
};

export type HandLine = { section: string; line: string };

export type RepoProfile = {
  repo: string;
  text: string;
  /** Where the current revision came from. */
  source: string;
  /** The job the current revision came from; empty for a seed, a hand edit, or hot files. */
  job_id: string;
  /** Lines a person wrote, by section; learned changes never drop or replace them. */
  hand: HandLine[];
  revision: number;
  updated_at: number;
};

export type ProfileRevision = {
  n: number;
  text: string;
  source: string;
  job_id: string;
  at: number;
};

export type ProfileChange = { add: { section: string; line: string }[]; remove: string[] };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repo_profiles (
  repo TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_profile_revisions (
  id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS repo_profile_revisions_repo ON repo_profile_revisions (repo, at);
CREATE TABLE IF NOT EXISTS pr_files (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  path TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (repo, number, path)
);
`;

type Sections = Map<string, string[]>;

const norm = (line: string) =>
  line
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

/** The section a heading names, matched loosely so "## Hot Files" and "Hot files:" agree. */
function sectionOf(heading: string): string {
  const h = heading
    .replace(/^#+\s*/, "")
    .replace(/[*:]/g, "")
    .trim();
  return PROFILE_SECTIONS.find((s) => s.toLowerCase() === h.toLowerCase()) ?? h;
}

const HEADING = /^(#{1,6}\s+\S.*|\*\*[^*]+:?\*\*:?)\s*$/;

/** Sections and their lines; text before the first heading goes under Conventions. */
export function parseProfile(text: string): Sections {
  const out: Sections = new Map();
  let current = "Conventions";
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (HEADING.test(line.trim())) {
      current = sectionOf(line.trim());
      if (!out.has(current)) out.set(current, []);
      continue;
    }
    const list = out.get(current) ?? [];
    list.push(line.trim());
    out.set(current, list);
  }
  return out;
}

/** The fixed sections in order, then any others; empty sections are left out. */
export function renderProfile(sections: Sections): string {
  const names = [
    ...PROFILE_SECTIONS.filter((s) => sections.has(s)),
    ...[...sections.keys()].filter((s) => !(PROFILE_SECTIONS as readonly string[]).includes(s)),
  ];
  return names
    .filter((s) => sections.get(s)?.length)
    .map((s) => [`## ${s}`, ...(sections.get(s) ?? [])].join("\n"))
    .join("\n\n");
}

const bullet = (line: string) =>
  /^([-*]|\d+\.)\s/.test(line.trim()) ? line.trim() : `- ${line.trim()}`;

const allLines = (s: Sections) =>
  [...s.entries()].flatMap(([section, lines]) => lines.map((line) => ({ section, line })));

/**
 * Put back any hand line the new text lost, then trim each section's learned lines to its cap,
 * oldest first. Hand lines are never trimmed.
 */
export function keepHand(sections: Sections, hand: HandLine[]): Sections {
  const out: Sections = new Map([...sections].map(([k, v]) => [k, [...v]]));
  const present = new Set(allLines(out).map((l) => norm(l.line)));
  for (const h of hand) {
    if (present.has(norm(h.line))) continue;
    out.set(h.section, [...(out.get(h.section) ?? []), h.line]);
    present.add(norm(h.line));
  }
  const handSet = new Set(hand.map((h) => norm(h.line)));
  for (const [section, lines] of out) {
    const cap = CAPS[section as ProfileSection];
    if (cap === undefined) continue;
    let learned = lines.filter((l) => !handSet.has(norm(l))).length;
    out.set(
      section,
      lines.filter((l) => {
        if (learned <= cap || handSet.has(norm(l))) return true;
        learned--;
        return false;
      }),
    );
  }
  return out;
}

/** Apply a learned change: additions not already there, removals of learned lines only. */
export function applyChange(sections: Sections, change: ProfileChange, hand: HandLine[]): Sections {
  const handSet = new Set(hand.map((h) => norm(h.line)));
  const drop = new Set(change.remove.map(norm).filter((l) => !handSet.has(l)));
  const out: Sections = new Map(
    [...sections].map(([k, v]) => [k, v.filter((l) => !drop.has(norm(l)))]),
  );
  const present = new Set(allLines(out).map((l) => norm(l.line)));
  for (const a of change.add) {
    const line = bullet(a.line);
    if (!line.replace(/^-\s*/, "").trim() || present.has(norm(line))) continue;
    const section = sectionOf(a.section);
    out.set(section, [...(out.get(section) ?? []), line]);
    present.add(norm(line));
  }
  return out;
}

type Row = {
  repo: string;
  text: string;
  source: string;
  job_id: string;
  hand: string;
  updated_at: number;
};

export class RepoProfiles {
  private db: DatabaseSync;
  private records: RecordStore | undefined;
  /** When each repo's hot files were last counted, so a busy dashboard does not churn revisions. */
  private hotAt = new Map<string, number>();
  hotEveryMs = 6 * 3600_000;

  constructor(db: DatabaseSync, records?: RecordStore) {
    this.db = db;
    this.records = records;
    db.exec(SCHEMA);
    // The tables came with lanes (#135); hand lines and job ids came with #133.
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    const profile = cols("repo_profiles");
    if (!profile.includes("job_id"))
      db.exec("ALTER TABLE repo_profiles ADD COLUMN job_id TEXT NOT NULL DEFAULT ''");
    if (!cols("repo_profile_revisions").includes("job_id"))
      db.exec("ALTER TABLE repo_profile_revisions ADD COLUMN job_id TEXT NOT NULL DEFAULT ''");
    if (!profile.includes("hand")) {
      db.exec("ALTER TABLE repo_profiles ADD COLUMN hand TEXT NOT NULL DEFAULT '[]'");
      this.backfillHand();
    }
    // Profiles written before the record kind existed join the index once.
    if (records)
      for (const p of this.list())
        if (!records.has(`profile:${p.repo}`)) this.index(p.repo, p.text, p.updated_at);
  }

  /**
   * Profiles written before hand lines were tracked: replay each repo's revisions, and take
   * what every `hand` revision kept or added as the person's, as `write` does for a hand edit.
   */
  private backfillHand() {
    const repos = this.db.prepare("SELECT repo, text, source FROM repo_profiles").all() as {
      repo: string;
      text: string;
      source: string;
    }[];
    for (const r of repos) {
      const revs = this.db
        .prepare("SELECT text, source FROM repo_profile_revisions WHERE repo = ? ORDER BY id")
        .all(r.repo) as { text: string; source: string }[];
      if (!revs.length) revs.push({ text: r.text, source: r.source });
      let hand: HandLine[] = [];
      let prev = new Set<string>();
      for (const rev of revs) {
        const lines = allLines(parseProfile(rev.text));
        if (rev.source === "hand") {
          const kept = new Set(hand.map((h) => norm(h.line)));
          hand = lines.filter((l) => kept.has(norm(l.line)) || !prev.has(norm(l.line)));
        }
        prev = new Set(lines.map((l) => norm(l.line)));
      }
      const now = new Set(allLines(parseProfile(r.text)).map((l) => norm(l.line)));
      hand = hand.filter((h) => now.has(norm(h.line)));
      if (hand.length)
        this.db
          .prepare("UPDATE repo_profiles SET hand = ? WHERE repo = ?")
          .run(JSON.stringify(hand), r.repo);
    }
  }

  /** Whether a seed or a person has given this repo its baseline; learned lines alone do not. */
  seeded(repo: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM repo_profile_revisions WHERE repo = ? AND source IN ('seed', 'hand') LIMIT 1",
      )
      .get(repo);
  }

  get(repo: string): RepoProfile | undefined {
    const row = this.db.prepare("SELECT * FROM repo_profiles WHERE repo = ?").get(repo) as
      | Row
      | undefined;
    if (!row) return undefined;
    const n = this.db
      .prepare("SELECT COUNT(*) AS n FROM repo_profile_revisions WHERE repo = ?")
      .get(repo) as { n: number };
    return {
      repo: row.repo,
      text: row.text,
      source: row.source,
      job_id: row.job_id,
      hand: JSON.parse(row.hand) as HandLine[],
      revision: Number(n.n),
      updated_at: row.updated_at,
    };
  }

  list(): RepoProfile[] {
    return (
      this.db.prepare("SELECT repo FROM repo_profiles ORDER BY repo").all() as { repo: string }[]
    ).flatMap((r) => this.get(r.repo) ?? []);
  }

  /** Revisions, newest first. */
  revisions(repo: string, limit = 20): ProfileRevision[] {
    const rows = this.db
      .prepare(
        "SELECT id, text, source, job_id, at FROM repo_profile_revisions WHERE repo = ? ORDER BY id DESC LIMIT ?",
      )
      .all(repo, limit) as (Omit<ProfileRevision, "n"> & { id: number })[];
    const total = this.get(repo)?.revision ?? rows.length;
    return rows.map((r, i) => ({
      n: total - i,
      text: r.text,
      source: r.source,
      job_id: r.job_id,
      at: r.at,
    }));
  }

  /**
   * Write the whole profile. A hand edit (`hand`) sets which lines are the person's: those it
   * keeps from before, and those it adds or changes. Any other write keeps every hand line.
   * An unchanged text writes no revision.
   */
  write(
    repo: string,
    text: string,
    o: { source: string; job_id?: string; hand?: boolean },
    now = Date.now(),
  ): RepoProfile {
    const before = this.get(repo);
    const parsed = parseProfile(text);
    let hand = before?.hand ?? [];
    let sections: Sections;
    if (o.hand) {
      const old = new Set(
        before ? allLines(parseProfile(before.text)).map((l) => norm(l.line)) : [],
      );
      const kept = new Set(hand.map((h) => norm(h.line)));
      hand = allLines(parsed).filter((l) => kept.has(norm(l.line)) || !old.has(norm(l.line)));
      sections = parsed;
    } else sections = keepHand(parsed, hand);
    return this.save(repo, renderProfile(sections), hand, o, now, before);
  }

  /** Apply a learned change from a job or a seed; hand lines stay. */
  learn(
    repo: string,
    change: ProfileChange,
    o: { source: string; job_id?: string },
    now = Date.now(),
  ): RepoProfile | undefined {
    const before = this.get(repo);
    const hand = before?.hand ?? [];
    const sections = keepHand(applyChange(parseProfile(before?.text ?? ""), change, hand), hand);
    const text = renderProfile(sections);
    if (!text.trim()) return before;
    return this.save(repo, text, hand, o, now, before);
  }

  private save(
    repo: string,
    text: string,
    hand: HandLine[],
    o: { source: string; job_id?: string },
    now: number,
    before: RepoProfile | undefined,
  ): RepoProfile {
    if (before && before.text === text && JSON.stringify(before.hand) === JSON.stringify(hand))
      return before;
    this.db
      .prepare(
        `INSERT INTO repo_profiles (repo, text, source, job_id, hand, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo) DO UPDATE SET text = excluded.text, source = excluded.source,
           job_id = excluded.job_id, hand = excluded.hand, updated_at = excluded.updated_at`,
      )
      .run(repo, text, o.source, o.job_id ?? "", JSON.stringify(hand), now);
    if (!before || before.text !== text)
      this.db
        .prepare(
          "INSERT INTO repo_profile_revisions (repo, text, source, job_id, at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(repo, text, o.source, o.job_id ?? "", now);
    this.index(repo, text, now);
    return this.get(repo) as RepoProfile;
  }

  /** The current text as one `profile` record per repo. */
  private index(repo: string, text: string, now: number) {
    if (!this.records) return;
    const source = `profile:${repo}`;
    const row = this.db.prepare("SELECT id FROM records WHERE source = ? LIMIT 1").get(source) as
      | { id: string }
      | undefined;
    if (row) this.records.update(row.id, { text }, now);
    else
      this.records.add(
        { kind: "profile", project: repo, title: `Profile of ${repo}`, text, source },
        now,
      );
  }

  /**
   * Remember the files each open PR touches, then recount hot files for repos not counted
   * lately. PRs stay in the count after they merge, for 60 days from when they were last seen.
   */
  observe(d: Dashboard, now = Date.now()) {
    const put = this.db.prepare(
      `INSERT INTO pr_files (repo, number, path, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(repo, number, path) DO UPDATE SET seen_at = excluded.seen_at`,
    );
    for (const r of d.repos) {
      const repo = `${r.owner}/${r.name}`;
      for (const p of r.pulls) for (const f of p.files ?? []) put.run(repo, p.number, f, now);
      if (!this.get(repo) || now - (this.hotAt.get(repo) ?? 0) < this.hotEveryMs) continue;
      this.hotAt.set(repo, now);
      this.refreshHotFiles(repo, now);
    }
  }

  /** The files most often in recent PRs and in PRs that needed a conflict resolution. */
  hotFiles(repo: string, now = Date.now(), limit = 8): string[] {
    const since = now - 60 * 86_400_000;
    const prs = Number(
      (
        this.db
          .prepare(
            "SELECT COUNT(DISTINCT number) AS n FROM pr_files WHERE repo = ? AND seen_at >= ?",
          )
          .get(repo, since) as { n: number }
      ).n,
    );
    const hasWork = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work'").get(),
    );
    const conflicts = hasWork
      ? `(SELECT COUNT(DISTINCT w.number) FROM work w WHERE w.repo = f.repo
           AND w.action = 'resolve_conflicts' AND w.job_id IS NOT NULL
           AND w.number IN (SELECT number FROM pr_files g WHERE g.repo = f.repo AND g.path = f.path))`
      : "0";
    const rows = this.db
      .prepare(
        `SELECT f.path, COUNT(DISTINCT f.number) AS prs, ${conflicts} AS conflicts
         FROM pr_files f WHERE f.repo = ? AND f.seen_at >= ?
         GROUP BY f.path HAVING prs >= 2 OR conflicts >= 1
         ORDER BY conflicts DESC, prs DESC, f.path LIMIT ?`,
      )
      .all(repo, since, limit) as { path: string; prs: number; conflicts: number }[];
    return rows.map(
      (r) =>
        `- \`${r.path}\`: in ${r.prs} of the last ${prs} PRs${r.conflicts ? `, ${r.conflicts} with conflicts resolved` : ""}`,
    );
  }

  /** Replace the learned Hot files lines with the current count; hand lines stay. */
  refreshHotFiles(repo: string, now = Date.now()): RepoProfile | undefined {
    const before = this.get(repo);
    if (!before) return undefined;
    const hand = before.hand;
    const handSet = new Set(hand.map((h) => norm(h.line)));
    const sections = parseProfile(before.text);
    const lines = this.hotFiles(repo, now);
    sections.set("Hot files", [
      ...(sections.get("Hot files") ?? []).filter((l) => handSet.has(norm(l))),
      ...lines,
    ]);
    return this.save(
      repo,
      renderProfile(keepHand(sections, hand)),
      hand,
      { source: "hot files" },
      now,
      before,
    );
  }
}

/** The profile as a job or the capo reads it. */
export function profileBlock(p: RepoProfile): string {
  return [
    `What fio has learned about ${p.repo} (its repo profile, revision ${p.revision}). The repo's own files win where they disagree:`,
    "",
    p.text.trim(),
  ].join("\n");
}

/** Managed repos a message names, as owner/name or by the name alone. */
export function mentionedRepos(text: string, repos: string[]): string[] {
  const lower = text.toLowerCase();
  return repos.filter((r) => {
    const full = r.toLowerCase();
    if (lower.includes(full)) return true;
    const name = full.split("/")[1] ?? "";
    return name.length > 2 && new RegExp(`(?<![\\w/.-])${escapeRe(name)}(?![\\w-])`).test(lower);
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
