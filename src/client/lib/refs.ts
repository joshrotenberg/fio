/**
 * Issue and PR references in text: `owner/repo#12`, GitHub issue and pull URLs, and a bare
 * `#12` when the text belongs to a known repo. Pure, so both the dashboard and the chat use it.
 */
export type Ref = { repo: string; number: number; text: string };

// GitHub owners are letters, digits and hyphens; repos may also have dots and underscores.
const REF =
  /https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)|(?<![\w/.-])([A-Za-z0-9-]+\/[\w.-]+)#(\d+)\b|(?<![\w/&#])#(\d+)\b/g;

/** A path with a file extension (`docs/x.md#12`) is a file anchor, not a repo. */
const FILE =
  /\.(md|mdx|txt|ts|tsx|js|jsx|json|rs|ex|exs|zig|clj|cljs|edn|sh|toml|ya?ml|html|css)$/i;

/** Text split into plain strings and references, in order. */
export function splitRefs(text: string, repo?: string): (string | Ref)[] {
  const out: (string | Ref)[] = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    const [whole, urlRepo, urlN, refRepo, refN, bareN] = m;
    if (refRepo && FILE.test(refRepo)) continue;
    const r = urlRepo ?? refRepo ?? (bareN ? repo : undefined);
    const n = Number(urlN ?? refN ?? bareN);
    if (!r) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ repo: r, number: n, text: whole });
    last = m.index + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export const refUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`;

/** A GitHub issue or pull URL as a reference, or null. */
export function refOfUrl(href: string | undefined): Ref | null {
  const m = href?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)$/);
  return m ? { repo: m[1] as string, number: Number(m[2]), text: href as string } : null;
}

// Code, links and autolinks are left alone.
const KEEP = /(```[\s\S]*?```|`[^`\n]*`|\[[^\]]*\]\([^)]*\)|<https?:[^>]*>)/g;

/**
 * Markdown with `owner/repo#12` and bare GitHub issue and pull URLs turned into links that read
 * `owner/repo#12`. Bare `#12` is left alone, since a chat message can mention several repos.
 */
export function linkRefsMarkdown(md: string): string {
  return md
    .split(KEEP)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : splitRefs(part)
            .map((x) =>
              typeof x === "string" ? x : `[${x.repo}#${x.number}](${refUrl(x.repo, x.number)})`,
            )
            .join(""),
    )
    .join("");
}
