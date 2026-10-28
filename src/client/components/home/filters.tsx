import { type ReactNode, useEffect, useState } from "react";
import { RepoTag } from "./ui.tsx";

const KINDS = [
  ["all", "Everything"],
  ["writes", "Writes"],
  ["questions", "Questions"],
  ["failures", "Failures"],
  ["proposals", "Proposals"],
  ["flight", "In flight"],
  ["releases", "Releases"],
  ["lately", "Lately"],
  ["research", "Research"],
] as const;

export type Kind = (typeof KINDS)[number][0];

export type Sort = "newest" | "oldest" | "repo";

export type Filter = { repo: string; kind: Kind; sort: Sort };

/** Kinds that are Needs you cards; their chips carry a count and hide at zero. */
const NEED_KINDS = new Set<Kind>(["writes", "questions", "failures", "proposals"]);

const ROW =
  "no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 md:mx-0 md:flex-wrap md:overflow-visible md:px-0";

/**
 * Repo and kind filters, and the sort. It stays at the top while the page scrolls; on a phone
 * each group is one row that scrolls sideways. Kind chips count the cards they would show.
 */
export function FilterBar({
  repos,
  filter,
  counts,
  onChange,
  tagKinds,
  tagKind,
  onTagKind,
}: {
  repos: string[];
  filter: Filter;
  counts: Partial<Record<Kind, number>>;
  onChange: (f: Filter) => void;
  tagKinds?: string[];
  tagKind: string;
  onTagKind: (kind: string) => void;
}) {
  const kinds = KINDS.filter(
    ([k]) => !NEED_KINDS.has(k) || (counts[k] ?? 0) > 0 || filter.kind === k,
  );
  return (
    <div className="sticky top-0 z-10 -mx-4 -my-2 flex flex-col gap-2 bg-paper/95 px-4 py-2 backdrop-blur">
      <div className={ROW}>
        <Chip on={filter.repo === "all"} onClick={() => onChange({ ...filter, repo: "all" })}>
          All repos
        </Chip>
        {repos.map((r) => (
          <Chip key={r} on={filter.repo === r} onClick={() => onChange({ ...filter, repo: r })}>
            {filter.repo === r ? (r.split("/")[1] ?? r) : <RepoTag repo={r} bare />}
          </Chip>
        ))}
      </div>
      <div className={ROW}>
        {tagKinds
          ? ["all", ...tagKinds].map((kind) => (
              <Chip key={kind} on={tagKind === kind} onClick={() => onTagKind(kind)}>
                {kind === "all" ? "All kinds" : kind}
              </Chip>
            ))
          : kinds.map(([k, label]) => (
              <Chip key={k} on={filter.kind === k} onClick={() => onChange({ ...filter, kind: k })}>
                {label}
                {NEED_KINDS.has(k) && counts[k] ? (
                  <span className="ml-1 tabular-nums opacity-70">{counts[k]}</span>
                ) : null}
              </Chip>
            ))}
        {!tagKinds && (
          <select
            value={filter.sort}
            onChange={(e) => onChange({ ...filter, sort: e.target.value as Sort })}
            aria-label="Sort"
            className="ml-auto shrink-0 rounded-full border border-line bg-paper px-2 py-1 text-xs pointer-coarse:min-h-9 pointer-coarse:text-sm"
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="repo">By repo</option>
          </select>
        )}
      </div>
    </div>
  );
}

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs pointer-coarse:min-h-9 pointer-coarse:px-3 pointer-coarse:text-sm ${on ? "bg-accent text-white" : "border border-line bg-paper text-muted hover:text-ink"}`}
    >
      {children}
    </button>
  );
}

export function sortRows<T extends { repo: string; at: number }>(rows: T[], sort: Sort): T[] {
  const out = [...rows];
  if (sort === "oldest") out.sort((a, b) => a.at - b.at);
  else if (sort === "repo") out.sort((a, b) => a.repo.localeCompare(b.repo) || b.at - a.at);
  else out.sort((a, b) => b.at - a.at);
  return out;
}

/** State kept per device, with a fallback when storage is not available. */
export function useStored<T>(key: string, fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
    } catch {
      return fallback;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }, [key, value]);
  return [value, setValue];
}
