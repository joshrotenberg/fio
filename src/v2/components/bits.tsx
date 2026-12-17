import type { ReactNode } from "react";
import type { Actor, StreamState, TaskStatus } from "../api/types";

const actorLabel: Record<Actor, string> = { claude: "Claude", codex: "Codex", you: "You" };

/** Provider chip: Claude filled, Codex outlined, You dashed. */
export function ActorChip({ actor }: { actor: Actor }) {
  const style =
    actor === "claude"
      ? "bg-ink text-white border-ink"
      : actor === "codex"
        ? "bg-white text-ink border-ink"
        : "bg-white text-need border-need border-dashed";
  return (
    <span className={`shrink-0 rounded-full border px-2 py-px text-[11px] font-medium ${style}`}>
      {actorLabel[actor]}
    </span>
  );
}

export const statusLabel: Record<TaskStatus, string> = {
  "needs-you": "Needs you",
  review: "Ready for review",
  running: "Running",
  scheduled: "Scheduled",
  done: "Done",
};

export const statusColor: Record<TaskStatus, string> = {
  "needs-you": "text-need border-need",
  review: "text-ok border-ok",
  running: "text-accent border-accent",
  scheduled: "text-muted border-muted",
  done: "text-ok border-ok",
};

export function StreamDot({ state }: { state: StreamState }) {
  const c =
    state === "needs-you"
      ? "bg-need"
      : state === "moving"
        ? "bg-accent"
        : "border-[1.5px] border-muted";
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${c}`} />;
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-2 pb-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
      {children}
    </div>
  );
}

export function SendIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

export function BackLink({ to, label }: { to: string; label: string }) {
  return (
    <a href={to} className="flex h-11 items-center gap-1.5 px-2 text-[15px] text-ink">
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M15 6l-6 6 6 6" />
      </svg>
      {label}
    </a>
  );
}

export function Loading() {
  return <div className="p-6 text-sm text-muted">Loading…</div>;
}

export function Failed({ error }: { error: Error }) {
  return (
    <div
      role="alert"
      className="m-4 rounded-lg border border-need-line bg-need-soft p-3 text-sm text-need"
    >
      {error.message}
    </div>
  );
}
