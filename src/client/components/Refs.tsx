import { type ReactNode, useState } from "react";
import Markdown from "react-markdown";
import type { Dashboard } from "../../shared/schema.ts";
import { api, type RefInfo } from "../lib/api.ts";
import { refOfUrl, refUrl, remarkRefs, splitRefs } from "../lib/refs.ts";

/** Titles of issues and PRs seen so far, by `owner/repo#n`, shared by every link. */
const known = new Map<string, RefInfo | Promise<RefInfo | null>>();

/** Open issues and PRs from the dashboard, so their links have a title without a request. */
export function seedRefs(dashboard: Dashboard | null) {
  for (const r of dashboard?.repos ?? []) {
    const repo = `${r.owner}/${r.name}`;
    for (const p of r.pulls)
      known.set(`${repo}#${p.number}`, {
        repo,
        number: p.number,
        title: p.title,
        kind: "pr",
        state: p.draft ? "draft" : "open",
        url: p.url,
      });
    for (const i of r.issues)
      known.set(`${repo}#${i.number}`, {
        repo,
        number: i.number,
        title: i.title,
        kind: "issue",
        state: "open",
        url: i.url,
      });
  }
}

const refLabel = (i: RefInfo) => `${i.title} (${i.kind === "pr" ? "PR" : "issue"}, ${i.state})`;

/** A link to an issue or PR whose hover shows its title, looked up on first hover if needed. */
export function RefLink(props: RefLinkProps) {
  // Keyed by identity so a link that is re-rendered for another reference starts fresh.
  return <RefLinkInner key={`${props.repo}#${props.number}`} {...props} />;
}

type RefLinkProps = {
  repo: string;
  number: number;
  /** The full destination when it is more than the issue page, such as a comment anchor. */
  href?: string;
  children: ReactNode;
  className?: string;
};

function RefLinkInner({ repo, number, href, children, className = "" }: RefLinkProps) {
  const key = `${repo}#${number}`;
  const cached = known.get(key);
  const [info, setInfo] = useState<RefInfo | null>(
    cached && !(cached instanceof Promise) ? cached : null,
  );
  const load = () => {
    if (info) return;
    let p = known.get(key);
    if (!p) {
      p = api.ref(repo, number).catch(() => null);
      known.set(key, p);
    }
    void Promise.resolve(p).then((x) => {
      if (x) {
        known.set(key, x);
        setInfo(x);
      }
    });
  };
  return (
    <a
      href={href ?? info?.url ?? refUrl(repo, number)}
      target="_blank"
      rel="noreferrer"
      title={info ? refLabel(info) : key}
      onMouseEnter={load}
      onFocus={load}
      onClick={(e) => e.stopPropagation()}
      className={`underline decoration-line underline-offset-2 hover:decoration-current ${className}`}
    >
      {children}
    </a>
  );
}

/** Text with its issue and PR references as links; a bare `#12` belongs to `repo`. */
export function Refs({ text, repo }: { text: string; repo?: string }) {
  return (
    <>
      {splitRefs(text, repo).map((x, i) =>
        typeof x === "string" ? (
          x
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts of one string, in order.
          <RefLink key={i} repo={x.repo} number={x.number} href={x.url}>
            {x.text}
          </RefLink>
        ),
      )}
    </>
  );
}

/** react-markdown's link: GitHub issue and pull links get the hover title; others open apart. */
export function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const ref = refOfUrl(href);
  if (ref)
    return (
      <RefLink repo={ref.repo} number={ref.number} href={ref.url}>
        {children}
      </RefLink>
    );
  return (
    <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2">
      {children}
    </a>
  );
}

const REMARK = [remarkRefs];
const COMPONENTS = { a: MarkdownLink };

/** Chat Markdown with issue and PR references as links. */
export function RefMarkdown({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={REMARK} components={COMPONENTS}>
      {children}
    </Markdown>
  );
}
