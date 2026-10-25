import { createContext, useContext } from "react";
import type { TagHit, TagView } from "../../shared/tags.ts";

export const TagNavigation = createContext<{
  selected: string[];
  select: (names: string[]) => void;
} | null>(null);

/** Every chip opens the same tag view, whether it came from chat or a panel. */
export function TagChips({ tags = [] }: { tags?: string[] }) {
  const navigation = useContext(TagNavigation);
  if (!tags.length) return null;
  return (
    <span className="flex flex-wrap gap-1 text-[10px]">
      {tags.map((tag) =>
        navigation ? (
          <button
            key={tag}
            type="button"
            onClick={() => navigation.select([tag])}
            className="rounded-full border border-line bg-paper px-1.5 py-0.5 text-muted hover:text-ink"
          >
            {tag}
          </button>
        ) : (
          <span key={tag} className="rounded-full border border-line px-1.5 text-muted">
            {tag}
          </span>
        ),
      )}
    </span>
  );
}

export function TagFilter({
  view,
  selected,
  select,
}: {
  view: TagView | null;
  selected: string[];
  select: (names: string[]) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <select
        aria-label="Add tag filter"
        value=""
        onChange={(e) => {
          if (e.target.value && !selected.includes(e.target.value))
            select([...selected, e.target.value]);
        }}
        className="rounded-full border border-line bg-paper px-2 py-1 text-xs"
      >
        <option value="">Filter by tag</option>
        {(view?.tags ?? []).map((t) => (
          <option key={t.name} value={t.name}>
            {t.name} ({t.items})
          </option>
        ))}
      </select>
      {selected.map((name) => (
        <button
          key={name}
          type="button"
          aria-label={`Remove tag ${name}`}
          onClick={() => select(selected.filter((n) => n !== name))}
          className="rounded-full bg-accent px-2 py-1 text-xs text-white"
        >
          {name} ×
        </button>
      ))}
      {!!view?.pending && (
        <span className="text-xs text-muted">
          {view.pending} awaiting topics{view.failed ? `, ${view.failed} with errors` : ""}
        </span>
      )}
    </div>
  );
}

export function TagResults({
  view,
  items,
  expand,
  onExpand,
  error,
}: {
  view: TagView | null;
  items: TagHit[];
  expand: number;
  onExpand: (depth: number) => void;
  error: string | null;
}) {
  const grouped = Map.groupBy(items, (item) => item.kind);
  return (
    <section className="flex flex-col gap-3" aria-label="Tag view">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <h2 className="font-semibold">{view?.selected.join(" + ") || "Tags"}</h2>
        <label className="ml-auto text-xs">
          Related tags{" "}
          <select
            aria-label="Expansion depth"
            value={expand}
            onChange={(e) => onExpand(Number(e.target.value))}
            className="rounded border border-line bg-paper px-2 py-1"
          >
            <option value={0}>Exact matches</option>
            <option value={1}>1 hop</option>
            <option value={2}>2 hops</option>
            <option value={3}>3 hops</option>
          </select>
        </label>
      </div>
      {(view?.selected ?? []).map((name) => {
        const tag = view?.tags.find((t) => t.name === name || t.aliases.includes(name));
        return tag?.description ? (
          <p key={name} className="text-xs text-muted">
            {tag.description}
            {tag.aliases.length ? ` (also ${tag.aliases.join(", ")})` : ""}
          </p>
        ) : null;
      })}
      {!!view?.neighbors.length && (
        <div className="text-xs text-muted">
          <p className="mb-1">Neighbors, weighted by shared items and explicit relations</p>
          <div className="flex flex-wrap gap-2">
            {view.neighbors.map((n) => (
              <span key={n.name} className="flex items-center gap-1">
                <TagChips tags={[n.name]} />
                <span>
                  {n.weight}
                  {n.relation ? ` · ${n.relation}` : ""}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-bad">
          {error}
        </p>
      )}
      {!view && !error && <p className="text-xs text-muted">Loading tags</p>}
      {view && !items.length && (
        <p className="text-sm text-muted">No items match these tags and filters.</p>
      )}
      {[...grouped].map(([kind, rows]) => (
        <div key={kind} className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">
            {kind} ({rows.length})
          </h3>
          {rows.map((item) => (
            <article key={item.key} className="rounded-xl border border-line bg-card px-3 py-2">
              <p className="text-sm">
                {item.url ? (
                  <a href={item.url} target="_blank" rel="noreferrer" className="hover:underline">
                    {item.title}
                  </a>
                ) : (
                  item.title
                )}
              </p>
              <p className="my-1 text-xs text-muted">
                {item.project}
                {item.project ? " · " : ""}
                {new Date(item.updated_at).toLocaleString()}
              </p>
              <details className="mb-1 text-xs">
                <summary className="cursor-pointer text-muted">Read item</summary>
                <p className="whitespace-pre-wrap">{item.text}</p>
              </details>
              <TagChips tags={item.tags} />
            </article>
          ))}
        </div>
      ))}
    </section>
  );
}
