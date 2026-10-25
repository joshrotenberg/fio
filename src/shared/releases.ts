import { z } from "zod";
import { dependencyBot } from "./dependencies.ts";

export const Release = z.object({
  tool: z.string(),
  base_sha: z.string().optional(),
  base_branch: z.string().optional(),
  versions: z.array(z.object({ package: z.string(), from: z.string().nullable(), to: z.string() })),
  changelog: z.string(),
  ships: z.array(z.number().int()),
  checks: z.array(z.object({ name: z.string(), state: z.string(), url: z.string() })),
  pending: z.array(
    z.object({
      number: z.number().int(),
      title: z.string(),
      breaking: z.boolean(),
      versions: z.array(z.string()).optional(),
    }),
  ),
  error: z.string().nullable(),
});
export type Release = z.infer<typeof Release>;
export type ReleaseOverride = false | { branches: string[] };
const TOOLS = [
  ["release-plz", "release-plz-"],
  ["release-please", "release-please--"],
  ["changesets", "changeset-release/"],
] as const;

/** Generated release PRs have a separate lifecycle from release-bearing code changes. */
export function releaseTool(
  p: { branch: string; body: string; author?: string },
  override?: ReleaseOverride,
): string | null {
  if (override === false || dependencyBot(p)) return null;
  if (override?.branches.some((prefix) => p.branch.startsWith(prefix))) return "configured";
  for (const [tool, prefix] of TOOLS) {
    if (p.branch.startsWith(prefix)) return tool;
    if (new RegExp(`(?:generated|created|maintained)[^\\n]{0,100}\\b${tool}\\b`, "i").test(p.body))
      return tool;
  }
  return /this pr was opened by the [^\n]*changesets release action/i.test(p.body)
    ? "changesets"
    : null;
}

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?`;
export function parseRelease(p: { title: string; body: string }, tool: string): Release {
  const versions: Release["versions"] = [];
  for (const m of p.body.matchAll(
    new RegExp(`\\x60([^\\x60]+)\\x60:\\s*v?(${VERSION})\\s*(?:->|→)\\s*v?(${VERSION})`, "g"),
  )) {
    versions.push({ package: m[1] as string, from: m[2] as string, to: m[3] as string });
  }
  for (const m of p.body.matchAll(
    new RegExp(
      `^\\|?\\s*\\x60?(@?[\\w./-]+)\\x60?\\s*(?:\\|\\s*|: ?|[ \\t]+)v?(${VERSION})(?:\\s*\\|)?`,
      "gm",
    ),
  )) {
    if (!versions.some((v) => v.package === m[1]))
      versions.push({ package: m[1] as string, from: null, to: m[2] as string });
  }
  if (!versions.length) {
    const to = new RegExp(`\\bv?(${VERSION})\\b`).exec(p.title)?.[1];
    if (to) versions.push({ package: "release", from: null, to });
  }
  const body = p.body.replace(/<[^>]*>/g, "");
  const start = /(?:^|\n)\s*(?:#+\s*)?(?:Changelog|Release notes)\b/i.exec(body);
  const changelog = (
    start
      ? body.slice(start.index).replace(/^\s*(?:#+\s*)?(?:Changelog|Release notes)\s*/i, "")
      : body
  )
    .replace(/\n---\s*\n[\s\S]*$/, "")
    .trim();
  return {
    tool,
    versions,
    changelog,
    ships: [
      ...new Set([...p.body.matchAll(/(?:#|\/pull\/)([1-9]\d*)\b/g)].map((m) => Number(m[1]))),
    ],
    checks: [],
    pending: [],
    error: null,
  };
}

export const breakingChange = (text: string) =>
  /BREAKING[ -]CHANGE\s*:|^[a-z]+(?:\([^)]*\))?!:/im.test(text);
export function requiredBump(from: string, messages: string): string {
  const [major = 0, minor = 0, patch = 0] = from.split(".").map(Number);
  if (breakingChange(messages)) return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
  if (/^feat(?:\([^)]*\))?:/im.test(messages)) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}
export function pendingRelease(
  p: { number: number; title: string; body: string },
  release: Release,
): Release["pending"][number] {
  const messages = `${p.title}\n${p.body}`;
  return {
    number: p.number,
    title: p.title,
    breaking: breakingChange(messages),
    versions: release.versions.flatMap((v) =>
      v.from ? [`${v.package} ${requiredBump(v.from, messages)}`] : [],
    ),
  };
}
export function releaseText(r: Release): string {
  return [
    ...r.versions.map((v) => `${v.package}: ${v.from ?? "unknown"} -> ${v.to}`),
    r.changelog,
    `Ships: ${r.ships.length ? r.ships.map((n) => `#${n}`).join(", ") : "not yet determined"}`,
    ...r.checks.map((c) => `${c.name}: ${c.state}`),
    ...r.pending.map(
      (p) =>
        `#${p.number} ${p.title} pending; merging first changes this release${p.breaking ? "; breaking change" : ""}${p.versions?.length ? `; requires ${p.versions.join(", ")}` : ""}`,
    ),
    r.error ? `Release data incomplete: ${r.error}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
