/** Dependency bots have a direct lifecycle, independent of release PR generators. */
export type Dependency = {
  bot: "dependabot" | "renovate";
  major: boolean;
  versions: { package: string; from: string; to: string }[];
};

/**
 * The bot behind a PR. The author decides: a branch name is whatever whoever pushed it chose,
 * so a `dependabot/` or `renovate/` branch counts only when the PR is also the person's own
 * (`me`), which covers a self-hosted Renovate running under their token. A contributor's PR
 * on such a branch is a contributor's PR.
 */
export function dependencyBot(
  p: { author?: string; branch: string },
  me?: string,
): Dependency["bot"] | null {
  for (const bot of ["dependabot", "renovate"] as const) {
    if (p.author === bot || p.author === `${bot}[bot]` || p.author === `app/${bot}`) return bot;
    if (me && p.author === me && p.branch.startsWith(`${bot}/`)) return bot;
  }
  return null;
}

export function dependencyOf(
  p: {
    author: string;
    branch: string;
    title: string;
    body?: string;
  },
  me?: string,
): Dependency | undefined {
  const bot = dependencyBot(p, me);
  if (!bot) return undefined;
  const versions: Dependency["versions"] = [];
  const match =
    /(?:bump|update)\s+(?:dependency\s+)?(.+?)\s+from\s+v?([\d][\w.+-]*)\s+to\s+v?([\d][\w.+-]*)/i.exec(
      p.title,
    );
  if (match)
    versions.push({
      package: match[1] as string,
      from: match[2] as string,
      to: match[3] as string,
    });
  // Dependabot group titles omit versions; each package has an Updates line in the body.
  if (bot === "dependabot" && !versions.length) {
    for (const match of (p.body ?? "").matchAll(
      /^Updates\s+`([^`]+)`\s+from\s+v?([\d][\w.+-]*)\s+to\s+v?([\d][\w.+-]*)/gim,
    ))
      versions.push({
        package: match[1] as string,
        from: match[2] as string,
        to: match[3] as string,
      });
  }
  // Renovate puts old and new versions in its package table when the title omits them.
  if (!versions.length) {
    for (const line of (p.body ?? "").split("\n")) {
      if (!line.trim().startsWith("|")) continue;
      const cells = line
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/`/g, "")
        .split("|")
        .map((c) => c.trim());
      const change =
        /[~^]?v?(\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?)\s*(?:->|→)\s*[~^]?v?(\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?)/.exec(
          cells.slice(2).join(" "),
        );
      if (change && cells[1])
        versions.push({ package: cells[1], from: change[1] as string, to: change[2] as string });
    }
  }
  // Renovate commonly omits the old version and explicitly labels major updates.
  const major =
    versions.some((v) => v.from.split(".")[0] !== v.to.split(".")[0]) ||
    /\(major\)|\bto v?\d+\b.*\bmajor\b/i.test(p.title);
  return { bot, versions, major };
}
