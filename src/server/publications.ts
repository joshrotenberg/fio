import type { DatabaseSync } from "node:sqlite";
import { parseRelease, Release, releaseTool } from "../shared/releases.ts";
import type { GitHub } from "./github.ts";
import { enrichRelease, releaseOverrides } from "./releases.ts";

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
  async track(repo: string, number: number, known?: Release) {
    let release = known;
    if (!release) {
      const p = await this.gh.rest<{
        title: string;
        body: string | null;
        head: { ref: string; sha: string };
        base?: { ref: string; sha: string };
      }>(`/repos/${repo}/pulls/${number}`);
      const tool = releaseTool(
        { branch: p.head.ref, body: p.body ?? "" },
        releaseOverrides()[repo],
      );
      if (!tool) return;
      release = parseRelease({ title: p.title, body: p.body ?? "" }, tool);
      if (!release.versions.length || release.versions.some((v) => v.package === "release")) {
        release = (
          await enrichRelease(this.gh, repo, p.base?.ref ?? "main", {
            number,
            head_sha: p.head.sha,
            release,
          })
        ).release;
      }
    }
    if (!release) return;
    if (!release.versions.length || release.versions.some((v) => v.package === "release"))
      release = { ...release, error: "versions not determined" };
    const previous = this.db
      .prepare("SELECT release FROM publications WHERE repo = ? AND number = ?")
      .get(repo, number) as { release: string } | undefined;
    if (
      previous &&
      Release.parse(JSON.parse(previous.release)).error === "versions not determined" &&
      release.error !== "versions not determined"
    )
      this.db
        .prepare("UPDATE publications SET release = ? WHERE repo = ? AND number = ?")
        .run(JSON.stringify(release), repo, number);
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
