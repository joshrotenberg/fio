import { href, type Route } from "../lib/route";
import { useOp } from "../lib/useOp";
import { SectionLabel, StreamDot } from "./bits";

export function Nav({ route }: { route: Route }) {
  const streams = useOp("stream/list", {});
  const workers = useOp("worker/list", {});
  const tasks = useOp("task/list", {});
  const open = tasks.data?.filter((t) => t.status !== "done").length ?? 0;
  const scheduled = tasks.data?.filter((t) => t.status === "scheduled").length ?? 0;
  const item = (active: boolean) =>
    `flex items-center gap-2 rounded-lg px-2 py-2 text-sm ${active ? "bg-accent-soft font-semibold" : "hover:bg-black/[.03]"}`;

  return (
    <nav
      aria-label="Streams"
      className="flex w-58 shrink-0 flex-col gap-5 border-r border-line bg-panel px-3.5 py-4"
    >
      <div className="flex items-center gap-2.5 px-1.5">
        <div className="flex size-7 items-center justify-center rounded-lg bg-ink text-sm font-bold text-white">
          f
        </div>
        <b className="text-base">fio</b>
        <span className="ml-auto text-[11px] text-muted">on regia</span>
      </div>
      <div className="flex flex-col gap-0.5">
        <a href={href({ kind: "home" })} className={item(route.kind === "home")}>
          Everything
        </a>
        <div className={item(false)}>
          Tasks<span className="ml-auto text-xs text-muted">{open}</span>
        </div>
        <div className={item(false)}>
          Scheduled<span className="ml-auto text-xs text-muted">{scheduled}</span>
        </div>
        <a
          href={href({ kind: "context", stream: "adrs" })}
          className={item(route.kind === "context")}
        >
          Shared context
        </a>
      </div>
      <div className="flex flex-col gap-0.5">
        <SectionLabel>Streams</SectionLabel>
        {streams.data?.map((s) => (
          <a
            key={s.id}
            href={href({ kind: "stream", id: s.id })}
            className={item(route.kind === "stream" && route.id === s.id)}
          >
            <StreamDot state={s.state} />
            {s.name}
            {s.state === "needs-you" && (
              <span className="ml-auto text-[11px] font-semibold text-need">needs you</span>
            )}
          </a>
        ))}
      </div>
      <div className="mt-auto flex flex-col gap-0.5 text-[13px]">
        <SectionLabel>Workers</SectionLabel>
        {workers.data?.map((w) => (
          <div key={w.id} className="flex flex-col px-2 py-1.5">
            <span>
              {w.provider === "claude" ? "Claude" : "Codex"} · {w.place}
            </span>
            <span className={`text-xs ${w.state === "waiting" ? "text-need" : "text-muted"}`}>
              {w.detail}
            </span>
          </div>
        ))}
        <div className="flex flex-col px-2 py-1.5">
          <span>Add a provider</span>
          <span className="text-xs text-muted">Gemini, a local model…</span>
        </div>
      </div>
    </nav>
  );
}
