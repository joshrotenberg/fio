/** An issue or PR named in text: `owner/repo#N`, a GitHub URL, or `#N` with a known repo. */
export type Ref = { repo: string; number: number; url: string };

/** What a reference points at, for the hover over its link. */
export type RefInfo = {
  repo: string;
  number: number;
  kind: "issue" | "pull";
  state: "open" | "draft" | "closed" | "merged";
  title: string;
  url: string;
};

export type RefSegment = { text: string; ref?: Ref };

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME = "[A-Za-z0-9_.-]{1,100}";

/** One pass over the text: a code span, a GitHub issue or PR URL, `owner/repo#N`, or `#N`. */
const PATTERN = new RegExp(
  [
    "(`+)[^`]*?\\1",
    `https://github\\.com/(${OWNER})/(${NAME})/(?:issues|pull)/(\\d+)(?:/[\\w-]+)*(?:[?#][\\w\\-./?=&%#]*[\\w])?`,
    `(?<![\\w/.-])(${OWNER})/(${NAME})#(\\d+)\\b`,
    "(?<![\\w/#&])#(\\d+)\\b",
  ].join("|"),
  "g",
);

/** The issue or PR page, which GitHub redirects to the right kind. */
export const refUrl = (repo: string, number: number) =>
  `https://github.com/${repo}/issues/${number}`;

/** `owner/repo#N`, the key a reference is cached and looked up by. */
export const refKey = (repo: string, number: number) => `${repo}#${number}`;

/**
 * Split text into plain runs and references. A bare `#N` is a reference only when `repo` is
 * given; code spans stay plain text.
 */
export function splitRefs(text: string, repo?: string): RefSegment[] {
  const out: RefSegment[] = [];
  let last = 0;
  const push = (s: string) => {
    if (!s) return;
    const prev = out[out.length - 1];
    if (prev && !prev.ref) prev.text += s;
    else out.push({ text: s });
  };
  for (const m of text.matchAll(PATTERN)) {
    const [whole, tick, urlOwner, urlName, urlNumber, owner, name, number, bare] = m;
    let ref: Ref | undefined;
    if (tick) ref = undefined;
    else if (urlNumber)
      ref = { repo: `${urlOwner}/${urlName}`, number: Number(urlNumber), url: whole };
    else if (number) {
      if (
        /\.(md|mdx|txt|ts|tsx|js|jsx|json|rs|ex|exs|zig|clj|cljs|edn|sh|toml|ya?ml|html|css)$/i.test(
          name ?? "",
        )
      )
        continue;
      const r = `${owner}/${name}`;
      ref = { repo: r, number: Number(number), url: refUrl(r, Number(number)) };
    } else if (bare && repo?.includes("/"))
      ref = { repo, number: Number(bare), url: refUrl(repo, Number(bare)) };
    if (!ref) continue;
    push(text.slice(last, m.index));
    out.push({ text: whole, ref });
    last = m.index + whole.length;
  }
  push(text.slice(last));
  return out;
}

/** The reference a GitHub URL points at, or undefined when it is not an issue or PR. */
export function parseRefUrl(href: string): Ref | undefined {
  const m =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/#?].*)?$/.exec(href);
  return m ? { repo: `${m[1]}/${m[2]}`, number: Number(m[3]), url: href } : undefined;
}

/** The first `owner/repo` named in a line, for the bare `#N` under a context card's title. */
export function repoIn(text: string): string | undefined {
  return new RegExp(`(?<![\\w/.-])(${OWNER}/${NAME})(?=#\\d|[\\s:]|$)`).exec(text)?.[1];
}
