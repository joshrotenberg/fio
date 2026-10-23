import { ArrowUp, Square, Wrench } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import type { ChatEvent, Message, Part } from "../../shared/schema.ts";
import { api, streamChat } from "../lib/api.ts";

type Activity = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  done: boolean;
  error: boolean;
};

/** The one conversation: stored messages, then the turn in flight. */
export function Chat({ onTurnEnd }: { onTurnEnd?: () => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [activity, setActivity] = useState<Activity[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api
      .messages()
      .then((r) => setMessages(r.messages))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoaded(true));
    return () => abort.current?.abort();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on every change
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages, draft, activity, busy]);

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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div className="mx-auto flex max-w-2xl flex-col gap-2">
          {loaded && messages.length === 0 && (
            <p className="py-10 text-center text-sm text-muted">
              This is the whole conversation. Ask about your repos to start.
            </p>
          )}
          {messages.map((m) => (
            <MessageView key={m.id} message={m} />
          ))}
          {activity.map((a) => (
            <ActivityLine key={a.id} name={a.name} input={a.input} done={a.done} error={a.error} />
          ))}
          {busy && (draft || activity.length === 0) && (
            <Bubble from="assistant">
              {draft ? <Markdown>{draft}</Markdown> : <span className="text-muted">…</span>}
            </Bubble>
          )}
          {error && <p className="text-sm text-bad">{error}</p>}
          <div ref={end} />
        </div>
      </div>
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

function MessageView({ message }: { message: Message }) {
  const items: ReactElement[] = [];
  message.parts.forEach((p, i) => {
    const key = `${message.id}-${i}`;
    if (p.type === "text" && p.text.trim()) {
      items.push(
        <Bubble key={key} from={message.role}>
          {message.role === "assistant" ? <Markdown>{p.text}</Markdown> : p.text}
        </Bubble>,
      );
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
      <Wrench size={12} className={done ? "" : "animate-pulse"} />
      <span className="font-mono">{name}</span>
      <span className="truncate">{args}</span>
    </div>
  );
}
