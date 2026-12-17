import { useState } from "react";
import type { Task, TaskStatus } from "../api/types";
import { href } from "../lib/route";
import { useOp } from "../lib/useOp";
import { ActorChip, Failed, statusColor, statusLabel } from "./bits";

type Tab = "all" | "needs-you" | "review" | "scheduled";
const tabs: [Tab, string][] = [
  ["all", "All"],
  ["needs-you", "Needs you"],
  ["review", "Review"],
  ["scheduled", "Scheduled"],
];
const order: TaskStatus[] = ["needs-you", "review", "running", "scheduled", "done"];

export function taskLink(t: Task): string {
  return t.decision
    ? href({ kind: "decision", id: t.decision })
    : href({ kind: "stream", id: t.stream });
}

export function TaskRow({ t }: { t: Task }) {
  return (
    <a href={taskLink(t)} className="flex gap-2.5 border-t border-[#EEF0F3] py-2.5 text-ink">
      <span
        aria-hidden
        className={`mt-0.5 size-3.5 shrink-0 rounded-full border-2 ${statusColor[t.status]}`}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-sm font-semibold">{t.title}</span>
          <ActorChip actor={t.actor} />
        </span>
        <span className="text-xs leading-snug">
          <span className={`font-semibold ${statusColor[t.status]}`}>{statusLabel[t.status]}</span>
          <span className="text-muted">
            {" "}
            · {t.stream} · {t.note}
          </span>
        </span>
      </span>
    </a>
  );
}

/** The tasks rail: every task across streams, filtered by tab. */
export function Tasks({ className = "" }: { className?: string }) {
  const { data, error } = useOp("task/list", {});
  const [tab, setTab] = useState<Tab>("all");
  const shown = (data ?? [])
    .filter((t) => tab === "all" || t.status === tab)
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));

  return (
    <aside aria-label="Tasks" className={`flex min-h-0 flex-col bg-panel ${className}`}>
      <div className="flex flex-col gap-2.5 px-4.5 pt-4 pb-2.5">
        <b className="text-base">Tasks</b>
        <div role="tablist" className="flex flex-wrap gap-1">
          {tabs.map(([id, label]) => (
            <button
              type="button"
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`h-8 rounded-full px-3 text-[13px] font-semibold ${tab === id ? "bg-ink text-white" : "bg-[#E8EAEE]"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="flex h-9 items-center gap-2 rounded-[10px] border border-dashed border-[#C9CDD6] px-2.5 text-[13px] text-muted">
          <span aria-hidden>+</span>
          <span className="sr-only">New task</span>
          <input
            placeholder="Add a task and regia starts on it"
            className="flex-1 bg-transparent outline-none"
          />
        </label>
      </div>
      <div className="flex-1 overflow-y-auto px-4.5 pb-4">
        {error && <Failed error={error} />}
        {shown.map((t) => (
          <TaskRow key={t.id} t={t} />
        ))}
        {data && shown.length === 0 && <p className="py-4 text-sm text-muted">Nothing here.</p>}
      </div>
    </aside>
  );
}
