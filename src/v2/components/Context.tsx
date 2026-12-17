import { useState } from "react";
import type { Provider } from "../api/types";
import { href } from "../lib/route";
import { useOp } from "../lib/useOp";
import { ActorChip, BackLink, Failed, Loading } from "./bits";

/** One shared record per stream that every worker reads, whatever its provider. */
export function ContextView({ stream }: { stream: string }) {
  const { data, error, loading } = useOp("context/get", { stream });
  const [as, setAs] = useState<Provider>("codex");
  if (loading && !data) return <Loading />;
  if (error || !data) return <Failed error={error ?? new Error("not found")} />;

  return (
    <section aria-label="Shared context" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <BackLink to={href({ kind: "stream", id: stream })} label={stream} />
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-180 flex-col gap-3.5 px-5 py-5">
          <div>
            <h1 className="text-[22px] font-bold">Shared context</h1>
            <p className="text-sm leading-relaxed text-[#4A4F5C]">
              One record per stream. Every worker reads and writes the same one, whichever provider
              it runs on.
            </p>
          </div>
          <div role="tablist" className="flex gap-1 rounded-[10px] bg-[#E8EAEE] p-[3px]">
            {(["claude", "codex"] as const).map((p) => (
              <button
                type="button"
                key={p}
                role="tab"
                aria-selected={as === p}
                onClick={() => setAs(p)}
                className={`h-9 flex-1 rounded-lg text-[13px] font-semibold ${as === p ? "bg-white" : ""}`}
              >
                As {p === "claude" ? "Claude" : "Codex"} sees it
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">
            Same record, revision {data.rev}, for both. Nobody re-explains anything on a handoff.
          </p>
          {data.sections.map((s) => (
            <div
              key={s.name}
              className="flex flex-col gap-2 rounded-xl border border-line bg-white px-3.5 py-3"
            >
              <div className="flex">
                <b className="text-sm">{s.name}</b>
                <span className="ml-auto text-xs text-muted">{s.meta}</span>
              </div>
              {s.entries.map((e) => (
                <div key={e.text} className="flex items-start gap-2 text-[13px] leading-snug">
                  <span className="flex-1">{e.text}</span>
                  <ActorChip actor={e.by} />
                </div>
              ))}
            </div>
          ))}
          <code className="font-mono text-[11px] text-muted">
            {`{:context/stream :${data.stream} :rev ${data.rev} :readers #{${data.readers.map((r) => `:${r}`).join(" ")}}}`}
          </code>
        </div>
      </div>
    </section>
  );
}
