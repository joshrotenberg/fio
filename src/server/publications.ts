import type { DatabaseSync } from "node:sqlite";
import { parseRelease, Release, releaseTool } from "../shared/releases.ts";
import type { GitHub } from "./github.ts";
import { releaseOverrides } from "./releases.ts";

/** A merge starts publishing; only a published release confirms its version and tag. */
export class Publications {
  private db: DatabaseSync;
  private gh: GitHub;
  private note: (text: string) => void;
  private running = false;
  constructor(db: DatabaseSync, gh: GitHub, note: (text: string) => void) {
    this.db = db;
    this.gh = gh;
    this.note = note;
    db.exec(
      "CREATE TABLE IF NOT EXISTS publications (repo TEXT NOT NULL, number INTEGER NOT NULL, release TEXT NOT NULL, PRIMARY KEY (repo, number))",
    );
  }
  async track(repo: string, number: number) {
    const p = await this.gh.rest<{ title: string; body: string | null; head: { ref: string } }>(
      `/repos/${repo}/pulls/${number}`,
    );
    const tool = releaseTool({ branch: p.head.ref, body: p.body ?? "" }, releaseOverrides()[repo]);
    if (!tool) return;
    const release = parseRelease({ title: p.title, body: p.body ?? "" }, tool);
    const inserted = this.db
      .prepare("INSERT OR IGNORE INTO publications (repo, number, release) VALUES (?, ?, ?)")
      .run(repo, number, JSON.stringify(release));
    if (inserted.changes)
      this.note(
        `Merged release ${repo}#${number}: ${release.versions.map((v) => `${v.package} ${v.to}`).join(", ") || "versions unknown"}. Publication and tags are not confirmed yet.`,
      );
    await this.refresh();
  }
  async refresh() {
    if (this.running) return;
    this.running = true;
    try {
      for (const row of this.db.prepare("SELECT * FROM publications").all() as {
        repo: string;
        number: number;
        release: string;
      }[]) {
        const release = Release.parse(JSON.parse(row.release));
        for (const v of [...release.versions]) {
          for (const tag of [`${v.package}-v${v.to}`, `v${v.to}`, `${v.package}@${v.to}`]) {
            const published = await this.gh
              .rest<{ tag_name: string; html_url: string; draft: boolean }>(
                `/repos/${row.repo}/releases/tags/${encodeURIComponent(tag)}`,
              )
              .catch(() => null);
            if (!published || published.draft) continue;
            this.note(
              `${row.repo}#${row.number}: ${v.package} ${v.to} has a GitHub release, tag ${published.tag_name}: ${published.html_url}`,
            );
            release.versions = release.versions.filter((item) => item !== v);
            break;
          }
        }
        this.db
          .prepare("UPDATE publications SET release = ? WHERE repo = ? AND number = ?")
          .run(JSON.stringify(release), row.repo, row.number);
      }
    } finally {
      this.running = false;
    }
  }
}
