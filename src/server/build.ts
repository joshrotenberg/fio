import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Build } from "../shared/schema.ts";
import type { GitHub } from "./github.ts";

/** What scripts/deploy.sh writes into the tarball as build.json. */
const BuildFile = z.object({
  commit: z.string().min(7),
  deployed_at: z.number().int(),
  pr: z.number().int().positive().nullable().default(null),
});

export type BuildInfo = Pick<Build, "commit" | "source" | "deployed_at" | "pr">;

/** HEAD of the checkout at `root`, or null when it is not one. */
export function gitHead(root: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The commit the code at `root` came from: build.json when deploy.sh wrote one, else the
 * checkout's HEAD (`npm start` on the Mac), else unknown.
 */
export function readBuild(
  root: string,
  head: (root: string) => string | null = gitHead,
): BuildInfo {
  const file = join(root, "build.json");
  if (existsSync(file)) {
    try {
      const b = BuildFile.parse(JSON.parse(readFileSync(file, "utf8")));
      return { commit: b.commit, source: "deploy", deployed_at: b.deployed_at, pr: b.pr };
    } catch (e) {
      console.error(`build.json unreadable: ${e instanceof Error ? e.message : e}`);
    }
  }
  const commit = head(root);
  return commit
    ? { commit, source: "checkout", deployed_at: null, pr: null }
    : { commit: null, source: "unknown", deployed_at: null, pr: null };
}

/**
 * The running build, with how many commits the default branch has past it. The count comes
 * from GitHub's compare API and is kept a minute, so status polls do not each ask.
 */
export class Deployment {
  private info: BuildInfo;
  private o: { repo: string; branch: string; github: GitHub; startedAt: number; ttlMs: number };
  private behind: { at: number; value: Promise<number | null> } | null = null;

  constructor(
    info: BuildInfo,
    o: { repo: string; github: GitHub; branch?: string; startedAt?: number; ttlMs?: number },
  ) {
    this.info = info;
    this.o = {
      repo: o.repo,
      github: o.github,
      branch: o.branch ?? "main",
      startedAt: o.startedAt ?? Date.now(),
      ttlMs: o.ttlMs ?? 60_000,
    };
  }

  private countBehind(): Promise<number | null> {
    const { commit } = this.info;
    if (!commit || !this.o.github.configured) return Promise.resolve(null);
    return this.o.github
      .rest<{ ahead_by: number }>(`/repos/${this.o.repo}/compare/${commit}...${this.o.branch}`, {
        per_page: 1,
      })
      .then((r) => (typeof r.ahead_by === "number" ? r.ahead_by : null))
      .catch((e) => {
        console.error(`build: comparing ${commit.slice(0, 7)} to ${this.o.branch}: ${e}`);
        return null;
      });
  }

  async status(now = Date.now()): Promise<Build> {
    if (!this.behind || now - this.behind.at >= this.o.ttlMs)
      this.behind = { at: now, value: this.countBehind() };
    return {
      repo: this.o.repo,
      ...this.info,
      started_at: this.o.startedAt,
      branch: this.o.branch,
      behind: await this.behind.value,
    };
  }
}

/** One line for the capo: what is deployed, when, and whether the default branch moved. */
export function renderBuild(b: Build): string {
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
  if (!b.commit) return `Running build of ${b.repo}: commit unknown, started ${iso(b.started_at)}.`;
  const parts = [`Running build of ${b.repo}: commit ${b.commit.slice(0, 7)}`];
  if (b.source === "deploy" && b.deployed_at) parts.push(`deployed ${iso(b.deployed_at)}`);
  if (b.source === "checkout") parts.push("run from a checkout");
  if (b.pr) parts.push(`from ${b.repo}#${b.pr}`);
  parts.push(`started ${iso(b.started_at)}`);
  const ahead =
    b.behind === null
      ? `unknown whether ${b.branch} has moved`
      : b.behind === 0
        ? `${b.branch} has no newer commits`
        : `${b.branch} is ${b.behind} commit${b.behind === 1 ? "" : "s"} ahead`;
  return `${parts.join(", ")}; ${ahead}.`;
}
