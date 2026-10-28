import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { RepoStatus } from "../../shared/schema.ts";

export const CHECK_LABELS = {
  success: "checks passed",
  failure: "checks failed",
  pending: "checks running",
  none: "no checks",
  unknown: "checks unknown",
};

export function CheckDot({ state }: { state: RepoStatus["pulls"][number]["checks"] | "unknown" }) {
  const color = {
    success: "bg-ok",
    failure: "bg-bad",
    pending: "bg-wait",
    none: "bg-line",
    unknown: "bg-line",
  }[state];
  const label = CHECK_LABELS[state];
  return (
    <span
      role="img"
      title={label}
      aria-label={label}
      className={`h-2 w-2 shrink-0 rounded-full ${color}`}
    />
  );
}

export function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="rounded-xl border border-line bg-card">
      <header className="flex items-center gap-1 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex flex-1 items-center gap-1 text-left text-sm font-semibold"
        >
          {title}
          {open ? (
            <ChevronDown size={14} className="text-muted" />
          ) : (
            <ChevronRight size={14} className="text-muted" />
          )}
        </button>
        {action}
      </header>
      {open && <div className="border-t border-line px-3 py-2">{children}</div>}
    </section>
  );
}

export function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="truncate">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}
