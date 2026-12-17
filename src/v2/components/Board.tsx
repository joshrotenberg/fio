import { href } from "../lib/route";
import { useOp } from "../lib/useOp";
import { ActorChip, Failed, StreamDot, statusColor } from "./bits";
import { taskLink } from "./Tasks";

/** The dashboard: what needs you, then each stream as a lane. */
export function Board() {
  const streams = useOp("stream/list", {});
  const tasks = useOp("task/list", {});
  const all = tasks.data ?? [];
  const needs = all.filter((t) => t.status === "needs-you");
  const done = all.filter((t) => t.status === "done");

  return (
    <section aria-label="Board" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="flex flex-col gap-6 px-6 py-5">
        {(streams.error || tasks.error) && (
          <Failed error={(streams.error ?? tasks.error) as Error} />
        )}
        <div className="flex flex-col gap-3">
          <h2 className="text-[17px] font-bold">
            Needs you <span className="text-need">{needs.length}</span>
          </h2>
          {needs.length === 0 && (
            <p className="text-sm text-muted">Nothing. regia is handling it.</p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {needs.map((t) => (
              <a
                key={t.id}
                href={taskLink(t)}
                className="flex flex-col gap-1.5 rounded-xl border border-need-line bg-white p-3.5 text-ink"
              >
                <span className="text-[11px] font-bold tracking-wide text-need uppercase">
                  {t.decision ? "Decision" : "Approve"} · {t.stream}
                </span>
                <span className="text-sm font-semibold">{t.title}</span>
                <span className="text-[13px] text-muted">{t.note}</span>
                <span className="text-[13px] font-semibold text-accent">Open →</span>
              </a>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <h2 className="text-[17px] font-bold">Streams</h2>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {streams.data?.map((s) => (
              <a
                key={s.id}
                href={href({ kind: "stream", id: s.id })}
                className="flex flex-col gap-2 rounded-xl border border-line bg-white p-3.5 text-ink"
              >
                <span className="flex items-center gap-2">
                  <StreamDot state={s.state} />
                  <b className="text-[15px]">{s.name}</b>
                  <span className="ml-auto text-xs text-muted">{s.state}</span>
                </span>
                <span className="text-xs text-muted">{s.goal}</span>
                {all
                  .filter((t) => t.stream === s.id && t.status !== "done")
                  .map((t) => (
                    <span
                      key={t.id}
                      className="flex items-center gap-2 border-t border-[#EEF0F3] pt-2 text-[13px]"
                    >
                      <span
                        aria-hidden
                        className={`size-2 shrink-0 rounded-full border-4 ${statusColor[t.status]}`}
                      />
                      <span className="min-w-0 flex-1">{t.title}</span>
                      <ActorChip actor={t.actor} />
                    </span>
                  ))}
              </a>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5 text-[13px]">
          <h2 className="mb-1 text-[17px] font-bold">Since you were here</h2>
          {done.map((t) => (
            <div key={t.id}>
              {t.title} <span className="text-muted">· {t.note}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
