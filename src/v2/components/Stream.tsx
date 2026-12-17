import { href } from "../lib/route";
import { useOp } from "../lib/useOp";
import { BackLink, Failed, Loading } from "./bits";
import { TaskRow } from "./Tasks";

export function StreamView({ id }: { id: string }) {
  const streams = useOp("stream/list", {});
  const tasks = useOp("task/list", { stream: id });
  const s = streams.data?.find((x) => x.id === id);
  if (streams.loading && !streams.data) return <Loading />;
  if (!s) return <Failed error={streams.error ?? new Error(`no stream ${id}`)} />;
  const list = tasks.data ?? [];
  const count = (st: string) => list.filter((t) => t.status === st).length;

  return (
    <section aria-label={`Stream ${s.name}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <BackLink to={href({ kind: "home" })} label="Everything" />
        <a
          href={href({ kind: "context", stream: id })}
          className="ml-auto pr-2 text-[13px] font-semibold"
        >
          Shared context →
        </a>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-180 flex-col gap-4 px-5 py-5">
          <div>
            <div className="text-xs font-semibold tracking-wide text-muted uppercase">
              Stream · priority {s.priority}
            </div>
            <h1 className="text-[22px] font-bold">{s.name}</h1>
            <p className="text-sm text-[#4A4F5C]">{s.goal}</p>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {[
              ["running", "running"],
              ["scheduled", "scheduled"],
              ["needs-you", "need you"],
            ].map(([st, label]) => (
              <div key={st} className="rounded-[10px] border border-line bg-white p-2.5">
                <div className="text-lg font-bold">{count(st as string)}</div>
                <div
                  className={`text-[11px] ${st === "needs-you" ? "font-semibold text-need" : "text-muted"}`}
                >
                  {label}
                </div>
              </div>
            ))}
          </div>
          <div>
            {list.map((t) => (
              <TaskRow key={t.id} t={t} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
