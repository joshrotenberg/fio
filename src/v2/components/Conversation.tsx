import { type FormEvent, useEffect, useRef, useState } from "react";
import { call } from "../api/client";
import type { Message } from "../api/types";
import { useOp } from "../lib/useOp";
import { ActorChip, Failed, Loading, SendIcon } from "./bits";
import { DecisionInline } from "./Decision";

function Bubble({ m }: { m: Message }) {
  switch (m.kind) {
    case "user":
      return (
        <div className="max-w-[80%] self-end rounded-2xl rounded-br-md bg-accent px-3.5 py-2.5 text-white">
          {m.text}
        </div>
      );
    case "op":
      return (
        <div className="flex items-center gap-2.5 rounded-xl border border-line bg-white px-3.5 py-2.5 text-[13px]">
          <code className="min-w-0 truncate font-mono text-muted">{m.op}</code>
          <span className="ml-auto">{m.actor && <ActorChip actor={m.actor} />}</span>
        </div>
      );
    case "digest":
      return (
        <div className="rounded-2xl border border-line bg-white px-4 py-3.5">
          {m.text}
          <ol className="mt-2 list-decimal pl-5">
            {m.items?.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ol>
        </div>
      );
    case "check-in":
      return (
        <div className="rounded-2xl border border-need-line bg-need-soft px-4 py-3">
          <div className="mb-1 text-[11px] font-bold tracking-wide text-need uppercase">
            Needs you
          </div>
          {m.text}
          {m.decision && <DecisionInline id={m.decision} />}
        </div>
      );
    default:
      return (
        <div className="max-w-[88%] rounded-2xl border border-line bg-white px-3.5 py-2.5">
          {m.text}
        </div>
      );
  }
}

const stamp: Partial<Record<Message["kind"], string>> = {
  digest: "digest",
  "check-in": "check-in, nobody asked",
};

export function Conversation() {
  const { data, error, loading } = useOp("message/list", {});
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const count = data?.length ?? 0;

  // Keep the latest message in view, as a chat does.
  useEffect(() => {
    if (count > 0) end.current?.scrollIntoView({ block: "end" });
  }, [count]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setSending(true);
    try {
      await call("message/send", { text });
      setText("");
    } finally {
      setSending(false);
    }
  }

  return (
    <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-180 flex-col gap-3.5 px-6 py-5 text-sm leading-relaxed">
          {loading && !data && <Loading />}
          {error && <Failed error={error} />}
          {data?.map((m, i) => (
            <div key={m.id} className="flex flex-col gap-3.5">
              {(i === 0 || data[i - 1]?.at !== m.at) && (
                <div className="text-center text-xs text-muted">
                  {m.at}
                  {stamp[m.kind] ? ` · ${stamp[m.kind]}` : ""}
                </div>
              )}
              <Bubble m={m} />
            </div>
          ))}
          <div ref={end} />
        </div>
      </div>
      <form
        onSubmit={send}
        className="border-t border-line bg-panel px-6 pt-3.5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
      >
        <div className="mx-auto flex max-w-180 gap-2">
          <label htmlFor="composer" className="sr-only">
            Message regia
          </label>
          <input
            id="composer"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={sending}
            placeholder="Message regia, or @stream to aim it"
            className="h-12 flex-1 rounded-xl border border-[#C9CDD6] bg-white px-4 text-[15px] outline-accent"
          />
          <button
            type="submit"
            aria-label="Send"
            disabled={sending}
            className="flex size-12 items-center justify-center rounded-xl bg-accent text-white disabled:opacity-60"
          >
            <SendIcon />
          </button>
        </div>
      </form>
    </section>
  );
}
