import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type Components } from "react-markdown";
import type { Changes } from "../../shared/changes.ts";
import {
  parseRefUrl,
  type Ref,
  type RefInfo,
  refKey,
  refUrl,
  splitRefs,
} from "../../shared/refs.ts";
import type { Dashboard } from "../../shared/schema.ts";
import { api } from "../lib/api.ts";

/** What the client already knows about issues and PRs, keyed `owner/repo#N`. */
export const RefIndex = createContext<Map<string, RefInfo>>(new Map());

/** Open issues and PRs from the dashboard, and the PRs the Changes panel tracks. */
export function refIndex(dashboard: Dashboard | null, changes?: Changes | null) {
  const index = new Map<string, RefInfo>();
  for (const c of changes?.changes ?? []) {
    if (c.kind !== "pull" || c.number === null) continue;
    if (c.state === "unknown" || c.state === "committed") continue;
    const { repo, number, title, url, state } = c;
    index.set(refKey(repo, number), { repo, number, title, url, state, kind: "pull" });
  }
  for (const r of dashboard?.repos ?? []) {
    const repo = `${r.owner}/${r.name}`;
    for (const { number, title, url } of r.issues)
      index.set(refKey(repo, number), { repo, number, title, url, kind: "issue", state: "open" });
    for (const p of r.pulls)
      index.set(refKey(repo, p.number), {
        repo,
        number: p.number,
        title: p.title,
        url: p.url,
        kind: "pull",
        state: p.draft ? "draft" : "open",
      });
  }
  return index;
}

export function RefProvider({
  dashboard,
  changes,
  children,
}: {
  dashboard: Dashboard | null;
  changes?: Changes | null;
  children: ReactNode;
}) {
  const index = useMemo(() => refIndex(dashboard, changes), [dashboard, changes]);
  return <RefIndex value={index}>{children}</RefIndex>;
}

/** Lookups of references the dashboard does not have, once per page load. */
const looked = new Map<string, Promise<RefInfo | null>>();

function lookup(repo: string, number: number): Promise<RefInfo | null> {
  const key = refKey(repo, number);
  let info = looked.get(key);
  if (!info) {
    info = api.ref(repo, number).catch(() => null);
    looked.set(key, info);
  }
  return info;
}

const KIND = { issue: "Issue", pull: "Pull request" } as const;

/**
 * A link to an issue or PR. Hovering or focusing it shows the title, kind, and state, from
 * the dashboard when it has the item and from `/api/ref` otherwise.
 */
type RefLinkProps = {
  children: ReactNode;
  className?: string;
} & ({ to: Ref } | { repo: string; number: number; href?: string });

export function RefLink(props: RefLinkProps) {
  const to =
    "to" in props
      ? props.to
      : {
          repo: props.repo,
          number: props.number,
          url: props.href ?? refUrl(props.repo, props.number),
        };
  return <RefLinkInner key={refKey(to.repo, to.number)} to={to} {...props} />;
}

function RefLinkInner({
  to,
  children,
  className = "underline decoration-dotted underline-offset-2 hover:decoration-solid",
}: {
  to: Ref;
  children: ReactNode;
  className?: string;
}) {
  const known = useContext(RefIndex).get(refKey(to.repo, to.number));
  const [fetched, setFetched] = useState<RefInfo | null | undefined>(undefined);
  const [at, setAt] = useState<{ left: number; top: number; above: number } | null>(null);
  const [flipped, setFlipped] = useState(false);
  const anchor = useRef<HTMLAnchorElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const id = useId();
  const info = known ?? fetched;
  const show = () => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    setFlipped(false);
    setAt({
      left: Math.max(4, Math.min(rect.left, window.innerWidth - 292)),
      top: rect.bottom + 4,
      above: rect.top - 4,
    });
    if (!known && fetched === undefined) void lookup(to.repo, to.number).then(setFetched);
  };
  const hide = () => setAt(null);
  // Below the link by default; above it when the tooltip would run off the bottom.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the loaded title changes the height
  useLayoutEffect(() => {
    const height = tip.current?.offsetHeight;
    if (!at || !height) return;
    setFlipped(at.top + height > window.innerHeight && at.above - height >= 0);
  }, [at, info]);
  return (
    <>
      <a
        ref={anchor}
        href={to.url}
        target="_blank"
        rel="noreferrer"
        aria-describedby={at ? id : undefined}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={(e) => e.stopPropagation()}
        className={className}
      >
        {children}
      </a>
      {at &&
        createPortal(
          <span
            id={id}
            ref={tip}
            role="tooltip"
            style={
              flipped
                ? { left: at.left, bottom: window.innerHeight - at.above }
                : { left: at.left, top: at.top }
            }
            className="pointer-events-none fixed z-50 flex w-max max-w-72 flex-col rounded-lg border border-line bg-card px-2.5 py-1.5 text-left text-xs text-ink shadow-md"
          >
            <span className="text-muted">
              {to.repo}#{to.number}
              {info ? ` · ${KIND[info.kind]}, ${info.state}` : ""}
            </span>
            <span className="[overflow-wrap:anywhere]">
              {info ? info.title : info === null ? "Could not load the title." : "Loading"}
            </span>
          </span>,
          document.body,
        )}
    </>
  );
}

/** Plain text with its references as links. A bare `#N` links only when `repo` is given. */
export function Linked({ text, repo }: { text: string; repo?: string }) {
  return (
    <>
      {splitRefs(text, repo).map((s, i) =>
        s.ref ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments of one string, in order
          <RefLink key={i} to={s.ref}>
            {s.text}
          </RefLink>
        ) : (
          s.text
        ),
      )}
    </>
  );
}

export const Refs = Linked;

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };

/** Node types whose text is left alone: links already, and code. */
const LEAVE = new Set(["link", "linkReference", "definition", "inlineCode", "code", "html"]);

function linkText(node: MdNode, repo?: string) {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (LEAVE.has(child.type)) return [child];
    if (child.type !== "text") {
      linkText(child, repo);
      return [child];
    }
    return splitRefs(child.value ?? "", repo).map((s) =>
      s.ref
        ? {
            type: "link",
            url: s.ref.url,
            children: [
              {
                type: "text",
                value: s.text.startsWith("https://") ? refKey(s.ref.repo, s.ref.number) : s.text,
              },
            ],
          }
        : { type: "text", value: s.text },
    );
  });
}

/** A remark plugin that turns references in Markdown text into links. */
export function remarkRefs(options: { repo?: string } = {}) {
  return (tree: unknown) => linkText(tree as MdNode, options.repo);
}

const components: Components = {
  a: ({ node: _, href, children, ...rest }) => {
    const ref = href ? parseRefUrl(href) : undefined;
    return ref ? (
      <RefLink to={ref} className="">
        {children}
      </RefLink>
    ) : (
      <a href={href} target="_blank" rel="noreferrer" {...rest}>
        {children}
      </a>
    );
  },
};

/** Chat Markdown with references as links that show their title on hover. */
export function RefMarkdown({ children, repo }: { children: string; repo?: string }) {
  return (
    <Markdown remarkPlugins={[[remarkRefs, { repo }]]} components={components}>
      {children}
    </Markdown>
  );
}
