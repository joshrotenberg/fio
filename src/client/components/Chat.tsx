import { ArrowDown, ArrowUp, Square, Wrench } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { splitBubbles } from "../../shared/bubbles.ts";
import type { ChatEvent, Message, Part } from "../../shared/schema.ts";
import { api, streamChat } from "../lib/api.ts";

type Activity = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  done: boolean;
  error: boolean;
};
type Proposal = {
  id: string;
  kind: string;
  summary: string;
  input: Record<string, unknown>;
  status: string;
  note?: string;
};

/** The one conversation: stored messages, then the turn in flight. */
export function Chat({ onTurnEnd }: { onTurnEnd?: () => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [activity, setActivity] = useState<Activity[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    api
      .actions()
      .then((r) => setProposals(r.actions.filter((a) => a.status === "proposed")))
      .catch(() => {});
    api
      .messages()
      .then((r) => setMessages(r.messages))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoaded(true));
    return () => abort.current?.abort();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: follow new content when at the bottom
  useEffect(() => {
    if (atBottom) end.current?.scrollIntoView({ block: "end" });
  }, [messages, draft, activity, busy]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };
  const jumpToLatest = () => {
    end.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    setAtBottom(true);
  };

  const onEvent = (e: ChatEvent) => {
    switch (e.type) {
      case "user":
        setMessages((m) => [...m, e.message]);
        break;
      case "text":
        setDraft((d) => d + e.text);
        break;
      case "tool_call":
        setDraft("");
        setActivity((a) => [
          ...a,
          { id: e.id, name: e.name, input: e.input, done: false, error: false },
        ]);
        break;
      case "tool_result":
        setActivity((a) =>
          a.map((x) => (x.id === e.call_id ? { ...x, done: true, error: e.is_error } : x)),
        );
        break;
      case "assistant":
        setDraft("");
        setActivity([]);
        setMessages((m) => [...m, e.message]);
        break;
      case "proposal":
        setProposals((p) => [
          ...p,
          { id: e.id, kind: e.kind, summary: e.summary, input: e.input, status: "proposed" },
        ]);
        break;
      case "error":
        setError(e.error);
        break;
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setError("");
    setBusy(true);
    abort.current = new AbortController();
    try {
      await streamChat(text, onEvent, abort.current.signal);
    } catch (e) {
      if (!abort.current.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setDraft("");
      setActivity([]);
      onTurnEnd?.();
    }
  };

  const stop = () => abort.current?.abort();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div className="mx-auto flex max-w-2xl flex-col gap-2">
          {loaded && messages.length === 0 && (
            <p className="py-10 text-center text-sm text-muted">
              This is the whole conversation. Ask about your repos to start.
            </p>
          )}
          {messages.map((m, i) => (
            <MessageView key={m.id} message={m} previous={messages[i - 1]} />
          ))}
          {activity.map((a) => (
            <ActivityLine key={a.id} name={a.name} input={a.input} done={a.done} error={a.error} />
          ))}
          {proposals.map((p) => (
            <ProposalCard
              key={p.id}
              proposal={p}
              onResolved={(next) => {
                setProposals((all) => all.map((x) => (x.id === p.id ? next : x)));
                if (next.status === "done")
                  void api.messages().then((r) => setMessages(r.messages));
              }}
            />
          ))}
          {busy &&
            draft &&
            splitBubbles(draft).map((b, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: bubbles of one draft, in order
              <Bubble key={i} from="assistant">
                <Markdown>{b}</Markdown>
              </Bubble>
            ))}
          {busy && !draft && activity.length === 0 && (
            <Bubble from="assistant">
              <span className="text-muted">…</span>
            </Bubble>
          )}
          {error && <p className="text-sm text-bad">{error}</p>}
          <div ref={end} />
        </div>
      </div>
      {!atBottom && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-label="Jump to latest"
          className="absolute right-4 bottom-20 flex h-9 w-9 items-center justify-center rounded-full border border-line bg-card text-muted shadow-md"
        >
          <ArrowDown size={18} />
        </button>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        className="border-t border-line bg-paper px-4 pt-2 pb-[max(10px,env(safe-area-inset-bottom))]"
      >
        <div className="mx-auto flex max-w-2xl items-end gap-2">
          <textarea
            ref={box}
            value={input}
            rows={1}
            onChange={(e) => {
              setInput(e.target.value);
              const el = e.target;
              el.style.height = "auto";
              el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Message fio"
            className="min-w-0 flex-1 resize-none rounded-2xl border border-line bg-card px-4 py-2.5 leading-6 outline-none focus:border-accent"
          />
          {busy ? (
            <button
              type="button"
              onClick={stop}
              aria-label="Stop"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink text-paper"
            >
              <Square size={16} />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              aria-label="Send"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-white disabled:opacity-40"
            >
              <ArrowUp size={20} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

const GROUP_GAP = 10 * 60_000;

/** "Oct 18 2:51 PM", with the year only when it is not this year. */
export function formatStamp(t: number, now = Date.now()): string {
  const d = new Date(t);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

function MessageView({ message, previous }: { message: Message; previous?: Message }) {
  const items: ReactElement[] = [];
  if (!previous || message.created_at - previous.created_at > GROUP_GAP) {
    items.push(
      <div key={`${message.id}-stamp`} className="py-2 text-center text-xs text-muted">
        {formatStamp(message.created_at)}
      </div>,
    );
  }
  message.parts.forEach((p, i) => {
    const key = `${message.id}-${i}`;
    if (p.type === "text" && p.text.trim()) {
      if (message.role === "assistant") {
        splitBubbles(p.text.trim()).forEach((b, j) => {
          items.push(
            // biome-ignore lint/suspicious/noArrayIndexKey: bubbles of one stored part, in order
            <Bubble key={`${key}-${j}`} from="assistant">
              <Markdown>{b}</Markdown>
            </Bubble>,
          );
        });
      } else {
        items.push(
          <Bubble key={key} from="user">
            {p.text}
          </Bubble>,
        );
      }
    } else if (p.type === "tool_call") {
      items.push(<ActivityLine key={key} name={p.name} input={p.input} done error={false} />);
    }
  });
  return <>{items}</>;
}

function Bubble({ from, children }: { from: Message["role"]; children: ReactNode }) {
  return from === "user" ? (
    <div className="max-w-[85%] self-end whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent px-4 py-2.5 text-white">
      {children}
    </div>
  ) : (
    <div className="prose-chat max-w-[92%] self-start rounded-2xl rounded-bl-md border border-line bg-card px-4 py-2.5">
      {children}
    </div>
  );
}

function ActivityLine({
  name,
  input,
  done,
  error,
}: {
  name: string;
  input: Part extends { input: infer I } ? I : Record<string, unknown>;
  done: boolean;
  error: boolean;
}) {
  const args = Object.entries(input)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return (
    <div className={`flex items-center gap-2 px-1 text-xs ${error ? "text-bad" : "text-muted"}`}>
      <Wrench size={12} className={done ? "" : "animate-pulse text-brand"} />
      <span className="font-mono">{name}</span>
      <span className="truncate">{args}</span>
    </div>
  );
}

/** A write the capo proposed. Nothing happens until confirm; the result lands in the conversation. */
export function ProposalCard({
  proposal,
  onResolved,
}: {
  proposal: Proposal;
  onResolved: (p: Proposal) => void;
}) {
  const [busy, setBusy] = useState(false);
  const act = async (what: "confirm" | "dismiss") => {
    setBusy(true);
    try {
      const a = await api.action(proposal.id, what);
      onResolved({
        ...proposal,
        status: a.status,
        note: a.status === "done" ? String(a.result?.url ?? "") : (a.error ?? undefined),
      });
    } finally {
      setBusy(false);
    }
  };
  const text = proposal.input.body ?? proposal.input.comment;
  const body = typeof text === "string" ? text : "";
  return (
    <div className="mr-8 max-w-[92%] self-start rounded-2xl rounded-bl-md border border-brand/50 bg-card px-4 py-3 text-sm">
      <p className="text-xs uppercase tracking-wide text-brand">
        {proposal.kind.replaceAll("_", " ")}
      </p>
      <p className="font-medium">{proposal.summary}</p>
      {body && <p className="mt-1 whitespace-pre-wrap text-muted">{body.slice(0, 600)}</p>}
      {proposal.status === "proposed" ? (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("confirm")}
            className="rounded-full bg-accent px-3 py-1 text-white disabled:opacity-50"
          >
            Confirm
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("dismiss")}
            className="rounded-full border border-line px-3 py-1 disabled:opacity-50"
          >
            Dismiss
          </button>
        </div>
      ) : (
        <p className="mt-1 text-xs text-muted">
          {proposal.status}
          {proposal.note ? `: ${proposal.note}` : ""}
        </p>
      )}
    </div>
  );
}
