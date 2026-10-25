import { z } from "zod";
import {
  parseRelease,
  pendingRelease,
  type ReleaseOverride,
  releaseTool,
} from "../shared/releases.ts";
import type { PullSummary, RepoStatus } from "../shared/schema.ts";
import type { GitHub } from "./github.ts";

const Overrides = z.record(
  z.string(),
  z.union([z.literal(false), z.object({ branches: z.array(z.string().min(1)) })]),
);
/** Prefixes augment known tools; false disables release detection for a repository. */
export function releaseOverrides(
  raw = process.env.FIO_RELEASE_PRS ?? "{}",
): Record<string, ReleaseOverride> {
  return Overrides.parse(JSON.parse(raw));
}
export function classifyRelease(p: PullSummary, override?: ReleaseOverride): PullSummary {
  const tool = releaseTool(p, override);
  return tool
    ? {
        ...p,
        kind: "release",
        release: { ...parseRelease(p, tool), base_sha: p.base_sha, base_branch: p.base_branch },
      }
    : { ...p, kind: "pull", release: undefined };
}
export function pendingReleases(repo: RepoStatus): RepoStatus {
  const pending = repo.pulls.filter(
    (p) =>
      p.kind !== "release" &&
      !p.draft &&
      p.review === "approved" &&
      p.checks !== "failure" &&
      p.mergeable === "mergeable",
  );
  return {
    ...repo,
    pulls: repo.pulls.map((p) =>
      p.release
        ? {
            ...p,
            release: {
              ...p.release,
              pending: pending.map((item) =>
                pendingRelease(item, p.release as NonNullable<PullSummary["release"]>),
              ),
            },
          }
        : p,
    ),
  };
}
async function pages<T>(gh: GitHub, path: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= 10; page++) {
    const items = await gh.rest<T[]>(path, { per_page: 100, page });
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error(`too many results for ${path}`);
}
/** Release data failures stay visible and do not hide the rest of the dashboard. */
export async function enrichRelease<T extends Pick<PullSummary, "number" | "head_sha" | "release">>(
  gh: GitHub,
  repo: string,
  base: string,
  p: T,
): Promise<T> {
  if (!p.release) return p;
  const release = { ...p.release, versions: p.release.versions.map((v) => ({ ...v })) };
  try {
    const [files, tags, checks, statuses] = await Promise.all([
      pages<{ filename: string; patch?: string }>(gh, `/repos/${repo}/pulls/${p.number}/files`),
      pages<{ name: string }>(gh, `/repos/${repo}/tags`),
      gh.rest<{
        total_count: number;
        check_runs: { name: string; status: string; conclusion: string | null; html_url: string }[];
      }>(`/repos/${repo}/commits/${p.head_sha}/check-runs`, { per_page: 100 }),
      gh.rest<{ statuses: { context: string; state: string; target_url: string | null }[] }>(
        `/repos/${repo}/commits/${p.head_sha}/status`,
        { per_page: 100 },
      ),
    ]);
    release.checks = [
      ...checks.check_runs.map((c) => ({
        name: c.name,
        state: c.conclusion ?? c.status,
        url: c.html_url,
      })),
      ...statuses.statuses.map((c) => ({
        name: c.context,
        state: c.state,
        url: c.target_url ?? "",
      })),
    ];
    if (checks.check_runs.length < checks.total_count) throw new Error("check runs truncated");
    const needsManifests =
      !release.versions.length || release.versions.some((v) => !v.from || v.package === "release");
    for (const file of files) {
      if (!/(?:^|\/)(?:Cargo.toml|package.json)$/.test(file.filename)) continue;
      const from = /^-\s*["']?version["']?\s*[:=]\s*["']([^"']+)/m.exec(file.patch ?? "")?.[1];
      const to = /^\+\s*["']?version["']?\s*[:=]\s*["']([^"']+)/m.exec(file.patch ?? "")?.[1];
      if (!from || !to) continue;
      if (needsManifests) {
        const content = await gh.rest<{ content: string; encoding: string }>(
          `/repos/${repo}/contents/${file.filename.split("/").map(encodeURIComponent).join("/")}`,
          { ref: p.head_sha },
        );
        if (content.encoding !== "base64")
          throw new Error(`manifest encoding unknown: ${file.filename}`);
        const text = Buffer.from(content.content, "base64").toString("utf8");
        const name = file.filename.endsWith("package.json")
          ? (JSON.parse(text).name as string | undefined)
          : /(?:^|\n)\[package\]\s*\n(?:(?!\n\[)[\s\S])*?\bname\s*=\s*"([^"]+)"/.exec(text)?.[1];
        if (!name) throw new Error(`package name not determined: ${file.filename}`);
        release.versions = release.versions.filter((v) => v.package !== "release");
        const existing = release.versions.find((v) => v.package === name);
        if (existing) {
          existing.from = from;
          existing.to = to;
        } else release.versions.push({ package: name, from, to });
      }
    }
    if (!release.changelog)
      release.changelog = files
        .filter((f) => /changelog/i.test(f.filename))
        .map((f) =>
          (f.patch ?? "")
            .split("\n")
            .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
            .map((l) => l.slice(1))
            .join("\n"),
        )
        .join("\n\n");
    const baselines = [
      ...new Set(
        release.versions.map((v) =>
          v.from
            ? [`${v.package}-v${v.from}`, `${v.package}@${v.from}`, `v${v.from}`, v.from].find(
                (name) => tags.some((tag) => tag.name === name),
              )
            : undefined,
        ),
      ),
    ];
    if (!baselines.length || baselines.includes(undefined))
      throw new Error("previous release tag not determined for every package");
    const shipped = new Set<number>();
    for (const tag of baselines) {
      const comparison = await gh.rest<{ total_commits: number; commits: { sha: string }[] }>(
        `/repos/${repo}/compare/${encodeURIComponent(tag as string)}...${encodeURIComponent(release.base_sha || base)}`,
      );
      if (comparison.commits.length < comparison.total_commits)
        throw new Error("commit comparison truncated");
      const [owner, name] = repo.split("/");
      for (let offset = 0; offset < comparison.commits.length; offset += 50) {
        const batch = comparison.commits.slice(offset, offset + 50);
        const data = await gh.graphql<{
          repository: Record<
            string,
            { associatedPullRequests: { nodes: { number: number; merged: boolean }[] } } | null
          >;
        }>(
          `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${batch.map((c, i) => `c${i}: object(oid: ${JSON.stringify(c.sha)}) { ... on Commit { associatedPullRequests(first: 20) { nodes { number merged } } } }`).join("\n")} } }`,
        );
        for (const c of Object.values(data.repository))
          for (const item of c?.associatedPullRequests.nodes ?? [])
            if (item.merged) shipped.add(item.number);
      }
    }
    shipped.delete(p.number);
    release.ships = [...shipped].sort((a, b) => a - b);
  } catch (e) {
    release.error = e instanceof Error ? e.message : String(e);
  }
  return { ...p, release };
}
