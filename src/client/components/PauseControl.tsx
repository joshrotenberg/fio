import { Pause as PauseIcon, Play } from "lucide-react";
import { useState } from "react";
import type { PauseInfo } from "../../shared/schema.ts";
import { AuthError, api } from "../lib/api.ts";

const CHOICES: [string, number | undefined][] = [
  ["Until I resume", undefined],
  ["For 2 hours", 2],
  ["For 8 hours", 8],
];

function useRun(onChange: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      onChange();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** The header's Pause: a short menu of how long; Resume while paused. */
export function PauseButton({
  pause,
  onChange,
}: {
  pause: PauseInfo | null | undefined;
  onChange: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useRun(onChange);
  if (pause?.paused)
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(() => api.resume())}
        title={error ?? "Resume fio's automatic work"}
        className="ml-auto flex items-center gap-1.5 rounded-full bg-wait px-3 py-1.5 text-sm text-white disabled:opacity-50"
      >
        <Play size={14} /> Resume
      </button>
    );
  return (
    <div className="relative ml-auto">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={busy}
        onClick={() => setOpen(!open)}
        title={error ?? "Pause fio's automatic work; running jobs finish"}
        className="flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-sm disabled:opacity-50"
      >
        <PauseIcon size={14} /> Pause
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-20 mt-1 flex w-44 flex-col rounded-xl border border-line bg-card p-1 shadow-lg"
        >
          {CHOICES.map(([label, hours]) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                void run(() => api.pause({ hours }));
              }}
              className="rounded-lg px-3 py-2 text-left text-sm hover:bg-panel pointer-coarse:py-3"
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const at = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

/** While paused, the first thing on the dashboard: since when, until when, why, and Resume. */
export function PauseBanner({
  pause,
  onChange,
}: {
  pause: PauseInfo | null | undefined;
  onChange: () => void;
}) {
  const { busy, error, run } = useRun(onChange);
  if (!pause?.paused) return null;
  return (
    <section
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-wait/50 bg-card px-3 py-2"
    >
      <PauseIcon size={16} className="shrink-0 text-wait" />
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-semibold">Paused</span> since {at(pause.since ?? 0)}
        {pause.until ? `, until ${at(pause.until)}` : ", until resumed"}
        {pause.reason ? `: ${pause.reason}` : ""}.{" "}
        <span className="text-muted">Running jobs finish; nothing new starts.</span>
      </p>
      {error && (
        <p role="alert" className="basis-full text-xs text-bad">
          Request failed: {error}
        </p>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(() => api.resume())}
        className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-sm text-white disabled:opacity-50 pointer-coarse:min-h-10 pointer-coarse:px-4"
      >
        <Play size={14} /> Resume
      </button>
    </section>
  );
}
