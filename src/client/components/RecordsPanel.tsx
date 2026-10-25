import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type RecordHit } from "../lib/api.ts";
import { relativeTime } from "./Panels.tsx";
import { TagChips } from "./Tags.tsx";

/** fio's memory: search everything it has kept, or browse recent notes. */
export function RecordsPanel({ total }: { total: number }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<RecordHit[]>([]);
  const [open, setOpen] = useState<RecordHit | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      api
        .records(q)
        .then((r) => setHits(r.records))
        .catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <div className="flex flex-col gap-2 text-xs">
      <label className="flex items-center gap-2 rounded-lg border border-line bg-paper px-2 py-1">
        <Search size={12} className="shrink-0 text-muted" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={`Search ${total} records`}
          className="min-w-0 flex-1 bg-transparent outline-none"
        />
      </label>
      {hits.length === 0 && <p className="text-muted">{q ? "No matches" : "Nothing kept yet"}</p>}
      {hits.map((h) => (
        <div key={h.id}>
          <button
            type="button"
            onClick={() => setOpen(open?.id === h.id ? null : h)}
            className="text-left"
          >
            <span className="text-muted">{h.kind}</span>{" "}
            <span className="font-medium">{h.title}</span>
            <span className="float-right text-muted">{relativeTime(h.updated_at)}</span>
            {open?.id === h.id ? (
              <p className="mt-1 whitespace-pre-wrap text-ink">{h.text.slice(0, 2000)}</p>
            ) : (
              <p className="truncate text-muted">{h.snippet.replace(/[[\]]/g, "")}</p>
            )}
          </button>
          <TagChips tags={h.tags} />
        </div>
      ))}
    </div>
  );
}
