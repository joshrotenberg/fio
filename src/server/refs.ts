import { type RefInfo, refKey } from "../shared/refs.ts";
import type { GitHub } from "./github.ts";

type IssueResponse = {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  draft?: boolean;
  pull_request?: { merged_at: string | null };
};

/**
 * Issue and PR titles for the hover over a reference, read through the issues API (which
 * covers PRs too) and kept ten minutes. Concurrent lookups of one reference share a request.
 */
export class RefCache {
  private gh: GitHub;
  private ttlMs: number;
  private entries = new Map<string, { at: number; info: Promise<RefInfo> }>();

  constructor(gh: GitHub, ttlMs = 10 * 60_000) {
    this.gh = gh;
    this.ttlMs = ttlMs;
  }

  get(repo: string, number: number): Promise<RefInfo> {
    const key = refKey(repo, number);
    const hit = this.entries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.info;
    const info = this.fetch(repo, number);
    this.entries.set(key, { at: Date.now(), info });
    info.catch(() => this.entries.delete(key));
    if (this.entries.size > 1000) {
      for (const [k, v] of this.entries)
        if (Date.now() - v.at >= this.ttlMs) this.entries.delete(k);
    }
    return info;
  }

  private async fetch(repo: string, number: number): Promise<RefInfo> {
    const i = await this.gh.rest<IssueResponse>(`/repos/${repo}/issues/${number}`);
    const pull = Boolean(i.pull_request);
    return {
      repo,
      number: i.number,
      kind: pull ? "pull" : "issue",
      state:
        pull && i.pull_request?.merged_at
          ? "merged"
          : i.state === "open" && i.draft
            ? "draft"
            : i.state,
      title: i.title,
      url: i.html_url,
    };
  }
}
