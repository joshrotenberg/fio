import { useState } from "react";
import { call } from "../api/client";
import type { Decision } from "../api/types";
import { href } from "../lib/route";
import { useOp } from "../lib/useOp";
import { BackLink, Failed, Loading } from "./bits";

/** A decision's options as buttons, inside a chat card. */
export function DecisionInline({ id }: { id: string }) {
  const { data } = useOp("decision/get", { id });
  if (!data) return null;
  if (data.chosen) {
    const o = data.options.find((x) => x.id === data.chosen);
    return <div className="mt-2.5 text-[13px] font-semibold text-ok">Decided: {o?.label}</div>;
  }
  return (
    <div className="mt-2.5 flex flex-wrap gap-2">
      {data.options.map((o) => (
        <button
          type="button"
          key={o.id}
          onClick={() => call("decision/decide", { id, option: o.id })}
          className={`h-10 rounded-[10px] px-3.5 text-[13px] ${o.id === data.recommended ? "bg-ink font-semibold text-white" : "border border-[#C9CDD6] bg-white"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The decision as regia would print it. */
function asEdn(d: Decision): string {
  const lines = [
    `{:decision/id :${d.id}`,
    ` :decision/stream :${d.stream}`,
    ` :decision/options [${d.options.map((o) => `:${o.id}`).join(" ")}]`,
    ` :decision/recommended :${d.recommended}`,
  ];
  if (d.chosen) lines.push(` :decision/chosen :${d.chosen}`);
  return `${lines.join("\n")}}`;
}

/** Full-screen decision view. */
export function DecisionView({ id }: { id: string }) {
  const { data, error, loading } = useOp("decision/get", { id });
  const [picked, setPicked] = useState<string>();
  if (loading && !data) return <Loading />;
  if (error || !data) return <Failed error={error ?? new Error("not found")} />;
  const choice = picked ?? data.chosen ?? data.recommended;
  const chosen = data.options.find((o) => o.id === choice);

  return (
    <section aria-label="Decision" className="flex min-h-0 flex-1 flex-col bg-ground">
      <header className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <BackLink to={href({ kind: "home" })} label="Everything" />
        <span className="ml-auto pr-2 text-xs font-bold text-need uppercase">
          Decision · {data.stream}
        </span>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-160 flex-col gap-4 px-5 py-5">
          <h1 className="text-[22px] leading-snug font-bold">{data.question}</h1>
          <p className="text-sm leading-relaxed">{data.context}</p>
          <fieldset className="flex flex-col gap-3" disabled={!!data.chosen}>
            <legend className="sr-only">Options</legend>
            {data.options.map((o) => (
              <label
                key={o.id}
                className={`flex cursor-pointer flex-col gap-1.5 rounded-xl bg-white p-3.5 text-sm ${o.id === choice ? "border-2 border-accent" : "border border-line"}`}
              >
                <input
                  type="radio"
                  name={`decision-${data.id}`}
                  value={o.id}
                  checked={o.id === choice}
                  onChange={() => setPicked(o.id)}
                  className="sr-only"
                />
                <span className="flex w-full items-center gap-2">
                  <b className="text-[15px]">{o.label}</b>
                  {o.id === data.recommended && (
                    <span className="ml-auto rounded-full bg-[#E3F2E9] px-2 py-0.5 text-[11px] font-bold text-[#1F5B3A]">
                      RECOMMENDED
                    </span>
                  )}
                </span>
                <span className="text-[#4A4F5C]">{o.consequence}</span>
              </label>
            ))}
          </fieldset>
          <pre className="overflow-x-auto rounded-xl bg-ink p-3.5 font-mono text-[11.5px] leading-relaxed text-[#E6E8EE]">
            {asEdn(data)}
          </pre>
        </div>
      </div>
      <div className="border-t border-line bg-panel px-5 pt-3 pb-[max(1.4rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto max-w-160">
          {data.chosen ? (
            <div className="rounded-[10px] bg-[#E3F2E9] p-3 text-sm text-[#1F5B3A]">
              Sent: {chosen?.label}. The driver picks it up on its next step.
            </div>
          ) : (
            <button
              type="button"
              onClick={() => call("decision/decide", { id, option: choice })}
              className="h-12 w-full rounded-xl bg-ink text-[15px] font-semibold text-white"
            >
              Decide: {chosen?.label}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
