import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  FileText,
  Paperclip,
  Reply,
  Square,
  ThumbsUp,
  Wrench,
  X,
} from "lucide-react";
import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ATTACHMENT_ACCEPT,
  type Attachment,
  attachmentUrl,
  MAX_ATTACHMENTS,
} from "../../shared/attachments.ts";
import { splitBubbles } from "../../shared/bubbles.ts";
import { repoIn } from "../../shared/refs.ts";
import {
  type ChatEvent,
  type ChatRequest,
  type ItemContext,
  type Message,
  messageText,
  type Part,
} from "../../shared/schema.ts";
import { api, attachChat, Dropped, stopChat, streamChat, TurnRunning } from "../lib/api.ts";
import { chatRows } from "../lib/chat-rows.ts";
import { DISCUSS_PROMPT } from "../lib/discussion.ts";
import { Linked, RefMarkdown } from "./Refs.tsx";
import { TagChips } from "./Tags.tsx";

type Activity = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  done: boolean;
  error: boolean;
};
type Proposal = {
  tags?: string[];
  id: string;
  kind: string;
  summary: string;
  input: Record<string, unknown>;
  status: string;
  note?: string;
};

/** The one conversation: stored messages, then the turn in flight. */
export function Chat({
  onTurnEnd,
  discussion,
  onDiscussed,
  visible = true,
  syncKey = 0,
}: {
  onTurnEnd?: () => void;
  /** Whether the pane is shown. The first reveal scrolls to the latest message. */
  visible?: boolean;
  /** Bumped when something outside the chat resolved a write; reloads cards and messages. */
  syncKey?: number;
  /** The next dashboard discussion; automatically sent after any current turn finishes. */
  discussion?: ItemContext;
  onDiscussed?: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [activity, setActivity] = useState<Activity[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const uploadingRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failedDiscussion, setFailedDiscussion] = useState<ItemContext | undefined>(undefined);
  const [reconnecting, setReconnecting] = useState(false);
  // The visibility handler outlives renders, so it reads busy through a ref.
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const abort = useRef<AbortController | null>(null);
  const stopped = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: syncKey is a reload trigger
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
  }, [syncKey]);

  useEffect(() => () => abort.current?.abort(), []);

  // A pane that loaded while hidden has no layout, so position it on its first reveal only;
  // later opens keep wherever the person left it.
  const positioned = useRef(false);
  useLayoutEffect(() => {
    if (!visible || !loaded || positioned.current) return;
    positioned.current = true;
    end.current?.scrollIntoView({ block: "end" });
    setAtBottom(true);
  }, [visible, loaded]);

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
        setMessages((m) => (m.some((x) => x.id === e.message.id) ? m : [...m, e.message]));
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
        setMessages((m) => (m.some((x) => x.id === e.message.id) ? m : [...m, e.message]));
        break;
      case "proposal":
        setProposals((p) =>
          p.some((x) => x.id === e.id)
            ? p
            : [
                ...p,
                {
                  id: e.id,
                  kind: e.kind,
                  summary: e.summary,
                  input: e.input,
                  tags: e.tags,
                  status: "proposed",
                },
              ],
        );
        break;
      case "error":
        setError(e.error);
        break;
    }
  };

  /** Reload what the server has: the conversation and open proposals. */
  const refresh = async () => {
    const [m, a] = await Promise.all([api.messages(), api.actions()]);
    setMessages(m.messages);
    setProposals(a.actions.filter((x) => x.status === "proposed"));
  };

  /**
   * Follow the turn in progress until it is done, reattaching after a dropped connection. The
   * server replays the turn from its first event, and the handlers ignore what is already here.
   */
  const follow = async () => {
    for (let attempt = 0; attempt < 30 && !stopped.current; attempt++) {
      abort.current = new AbortController();
      try {
        setDraft("");
        setActivity([]);
        const running = await attachChat(onEvent, abort.current.signal);
        setReconnecting(false);
        if (!running) break;
        return;
      } catch (e) {
        if (stopped.current || !(e instanceof Dropped)) throw e;
        setReconnecting(true);
        await new Promise((r) => setTimeout(r, Math.min(10_000, 1000 * 2 ** attempt)));
      }
    }
    setReconnecting(false);
  };

  const finish = async () => {
    setDraft("");
    setActivity([]);
    setReconnecting(false);
    await refresh().catch(() => {});
    busyRef.current = false;
    setBusy(false);
    onTurnEnd?.();
  };

  const send = async (
    request: ChatRequest = {
      text: input.trim(),
      reply_to: replyTo?.id,
      ...(attachments.length ? { attachments: attachments.map((a) => a.id) } : {}),
    },
    preserveDraft = false,
  ) => {
    const { text } = request;
    if ((!text && !request.attachments?.length) || busyRef.current || uploadingRef.current)
      return false;
    busyRef.current = true;
    if (!request.context && !preserveDraft) {
      setInput("");
      setReplyTo(null);
      setAttachments([]);
    }
    setError("");
    setFailedDiscussion(undefined);
    setBusy(true);
    setAtBottom(true);
    stopped.current = false;
    abort.current = new AbortController();
    let retry = false;
    let accepted = false;
    const restore = () => {
      if (request.context || accepted || preserveDraft) return;
      setInput(text);
      setReplyTo(replyTo);
      setAttachments(attachments);
    };
    try {
      await streamChat(
        request,
        (event) => {
          if (event.type === "user") accepted = true;
          onEvent(event);
        },
        abort.current.signal,
      );
    } catch (e) {
      if (e instanceof Dropped || e instanceof TurnRunning) {
        // The turn carries on without us; pick it up again.
        if (e instanceof TurnRunning) {
          if (request.context) retry = true;
          else restore();
        }
        setReconnecting(e instanceof Dropped);
        try {
          await follow();
        } catch (err) {
          if (!stopped.current) setError(err instanceof Error ? err.message : String(err));
        }
      } else if (!stopped.current) {
        restore();
        setError(e instanceof Error ? e.message : String(e));
        setFailedDiscussion(request.context);
      }
    } finally {
      await finish();
    }
    return !retry;
  };

  const sendingDiscussion = useRef<ItemContext | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: send uses the current render; only a new item or an idle chat triggers it
  useEffect(() => {
    if (!discussion || !loaded || busy || uploading || busyRef.current || sendingDiscussion.current)
      return;
    sendingDiscussion.current = discussion;
    void send({ text: DISCUSS_PROMPT, context: discussion }).then((consumed) => {
      sendingDiscussion.current = undefined;
      if (consumed) onDiscussed?.();
    });
  }, [discussion, loaded, busy, uploading]);

  const stop = () => {
    stopped.current = true;
    void stopChat().catch(() => {});
    abort.current?.abort();
  };

  // On load, and whenever the page comes back to the foreground: attach to a turn that is
  // still running, or just catch up on what happened meanwhile.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attach once per visibility change
  useEffect(() => {
    const catchUp = async () => {
      if (busyRef.current) return;
      const s = await api.status().catch(() => null);
      if (s?.turn) {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        stopped.current = false;
        try {
          await follow();
        } catch {}
        await finish();
      } else if (!busyRef.current) {
        await refresh().catch(() => {});
      }
    };
    void catchUp();
    const onVisible = () => {
      if (document.visibilityState === "visible") void catchUp();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const reply = (m: Message) => {
    setReplyTo(m);
    box.current?.focus();
  };

  /** Toggle a thumbs up, showing it at once and putting it back if the server refuses. */
  const react = (m: Message) => {
    const next = m.reaction ? null : "+1";
    const set = (reaction: Message["reaction"]) =>
      setMessages((all) => all.map((x) => (x.id === m.id ? { ...x, reaction } : x)));
    set(next);
    api.react(m.id, next).catch((e) => {
      set(m.reaction);
      setError(e instanceof Error ? e.message : String(e));
    });
  };

  const upload = async (files: File[]) => {
    if (uploadingRef.current || busyRef.current) return;
    if (attachments.length + files.length > MAX_ATTACHMENTS) {
      setError(`Attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    uploadingRef.current = true;
    setUploading(true);
    setError("");
    try {
      for (const file of files) {
        const { attachment } = await api.upload(file);
        setAttachments((all) => [...all, attachment]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      uploadingRef.current = false;
      setUploading(false);
      box.current?.focus();
    }
  };

  const rows = chatRows(messages);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div className="mx-auto flex max-w-2xl flex-col gap-2">
          {loaded && messages.length === 0 && (
            <p className="py-10 text-center text-sm text-muted">
              This is the whole conversation. Ask about your repos to start.
            </p>
          )}
          {rows.map(({ message: m, failure }, i) => (
            <div key={m.id} className="flex flex-col gap-2">
              <MessageView
                message={m}
                previous={rows[i - 1]?.message}
                quoted={m.reply_to ? messages.find((x) => x.id === m.reply_to) : undefined}
                onReply={reply}
                onReact={react}
              />
              {failure && (
                <div
                  role="alert"
                  id={`failure-${m.id}`}
                  className="flex items-center gap-2 px-1 py-1 text-xs text-bad"
                >
                  <AlertCircle size={16} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate" title={failure.cause}>
                    {failure.cause === "spawn E2BIG"
                      ? "Message too large for the provider process (spawn E2BIG)"
                      : failure.cause || "Turn failed"}
                  </span>
                  {failure.count > 1 && <span className="shrink-0">{failure.count} attempts</span>}
                  <button
                    type="button"
                    disabled={busy || uploading || !failure.request}
                    onClick={() => failure.request && void send(failure.request, true)}
                    className="shrink-0 rounded border border-bad px-2 py-1 disabled:opacity-50"
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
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
                <RefMarkdown>{b}</RefMarkdown>
              </Bubble>
            ))}
          {busy && !draft && activity.length === 0 && (
            <Bubble from="assistant">
              <span className="text-muted">…</span>
            </Bubble>
          )}
          {reconnecting && (
            <p className="text-sm text-muted">Reconnecting; the reply keeps being written.</p>
          )}
          {error && (
            <p role="alert" className="text-sm text-bad">
              {error}
            </p>
          )}
          {failedDiscussion && (
            <div className="flex flex-col items-start gap-2">
              <ContextCard context={failedDiscussion} />
              <button
                type="button"
                disabled={busy}
                onClick={() => void send({ text: DISCUSS_PROMPT, context: failedDiscussion })}
                className="rounded-full border border-line px-3 py-1 text-xs disabled:opacity-50"
              >
                Retry discussion
              </button>
            </div>
          )}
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
        {attachments.length > 0 && (
          <fieldset
            className="mx-auto mb-2 flex max-w-2xl flex-wrap gap-2"
            aria-label="Attachments"
          >
            {attachments.map((attachment) => (
              <div
                key={attachment.id}
                className="flex min-w-0 items-center gap-1 rounded-lg border border-line bg-card p-1"
              >
                <AttachmentView attachment={attachment} compact />
                <button
                  type="button"
                  aria-label={`Remove ${attachment.name}`}
                  disabled={uploading || busy}
                  onClick={() => setAttachments((all) => all.filter((a) => a.id !== attachment.id))}
                  className="shrink-0 rounded-full p-1 text-muted hover:bg-panel disabled:opacity-40"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </fieldset>
        )}
        {uploading && (
          <p role="status" className="mx-auto mb-2 max-w-2xl text-xs text-muted">
            Uploading attachments…
          </p>
        )}
        {replyTo && (
          <div className="mx-auto mb-2 flex max-w-2xl items-center gap-2 text-xs text-muted">
            <Reply size={12} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate border-l-2 border-line pl-2">
              {quoteText(replyTo)}
            </span>
            <button
              type="button"
              onClick={() => setReplyTo(null)}
              aria-label="Cancel reply"
              className="shrink-0 rounded-full p-1 hover:bg-panel"
            >
              <X size={14} />
            </button>
          </div>
        )}
        <div className="mx-auto flex max-w-2xl items-end gap-2">
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            aria-label="Choose attachments"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              void upload(files);
            }}
          />
          <button
            type="button"
            aria-label="Attach files"
            disabled={busy || uploading || attachments.length >= MAX_ATTACHMENTS}
            onClick={() => fileInput.current?.click()}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-line text-muted disabled:opacity-40"
          >
            <Paperclip size={18} />
          </button>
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
              } else if (e.key === "Escape" && replyTo) {
                setReplyTo(null);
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
              disabled={uploading || (!input.trim() && !attachments.length)}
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

/** One line of a message, for the quote above a reply. */
function quoteText(m: Message): string {
  const text = messageText(m).replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

function MessageView({
  message,
  previous,
  quoted,
  onReply,
  onReact,
}: {
  message: Message;
  previous?: Message;
  /** The message this one replies to, when it is loaded. */
  quoted?: Message;
  onReply: (m: Message) => void;
  onReact: (m: Message) => void;
}) {
  const items: ReactElement[] = [];
  if (!previous || message.created_at - previous.created_at > GROUP_GAP) {
    items.push(
      <div key={`${message.id}-stamp`} className="py-2 text-center text-xs text-muted">
        {formatStamp(message.created_at)}
      </div>,
    );
  }
  // A capo message's reaction sits on its last bubble.
  const lastText = message.parts.findLastIndex((p) => p.type === "text" && p.text.trim());
  let first = true;
  message.parts.forEach((p, i) => {
    const key = `${message.id}-${i}`;
    if (p.type === "text" && p.text.trim()) {
      const bubbles = message.role === "assistant" ? splitBubbles(p.text) : [p.text];
      bubbles.forEach((b, j) => {
        items.push(
          <Bubble
            // biome-ignore lint/suspicious/noArrayIndexKey: bubbles of one stored part, in order
            key={`${key}-${j}`}
            from={message.role}
            id={first ? `message-${message.id}` : undefined}
            quote={
              first && message.reply_to ? { id: message.reply_to, message: quoted } : undefined
            }
            context={first ? message.context : undefined}
            onReply={() => onReply(message)}
            reaction={
              message.role === "assistant" && i === lastText && j === bubbles.length - 1
                ? { on: message.reaction === "+1", toggle: () => onReact(message) }
                : undefined
            }
          >
            {message.role === "assistant" ? <RefMarkdown>{b}</RefMarkdown> : <Linked text={b} />}
          </Bubble>,
        );
        first = false;
      });
    } else if (p.type === "image" || p.type === "document") {
      items.push(
        <Bubble
          key={key}
          from={message.role}
          id={first ? `message-${message.id}` : undefined}
          quote={first && message.reply_to ? { id: message.reply_to, message: quoted } : undefined}
          context={first ? message.context : undefined}
          onReply={() => onReply(message)}
        >
          <AttachmentView attachment={p} />
        </Bubble>,
      );
      first = false;
    } else if (p.type === "tool_call") {
      items.push(<ActivityLine key={key} name={p.name} input={p.input} done error={false} />);
    }
  });
  return (
    <>
      {items}
      <TagChips tags={message.tags} />
    </>
  );
}

function AttachmentView({
  attachment,
  compact = false,
}: {
  attachment: Attachment;
  compact?: boolean;
}) {
  return (
    <a
      href={attachmentUrl(attachment.id)}
      target="_blank"
      rel="noreferrer"
      className="flex min-w-0 flex-col gap-1 text-sm underline"
    >
      {attachment.type === "image" ? (
        <img
          src={attachmentUrl(attachment.id)}
          alt={attachment.name}
          className={
            compact
              ? "h-16 max-w-32 rounded object-contain"
              : "max-h-64 max-w-full rounded object-contain"
          }
        />
      ) : (
        <span className="flex items-center gap-2">
          <FileText size={16} className="shrink-0" />
          <span className="max-w-48 truncate">{attachment.name}</span>
        </span>
      )}
      {attachment.type === "image" && (
        <span className="max-w-48 truncate text-xs">{attachment.name}</span>
      )}
    </a>
  );
}

/**
 * A chat bubble. With `quote`, the replied-to message sits above it as a small line that
 * scrolls to the original; with `onReply`, a reply action shows on hover (always on touch).
 * With `reaction`, a thumbs up does the same, and stays shown once it is set.
 */
function Bubble({
  from,
  children,
  id,
  quote,
  context,
  onReply,
  reaction,
}: {
  from: Message["role"];
  children: ReactNode;
  id?: string;
  quote?: { id: number; message?: Message };
  context?: ItemContext;
  onReply?: () => void;
  reaction?: { on: boolean; toggle: () => void };
}) {
  const user = from === "user";
  const bubble = user ? (
    <div className="min-w-0 whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent px-4 py-2.5 md:text-[15px] text-white">
      {children}
    </div>
  ) : (
    <div className="prose-chat min-w-0 rounded-2xl rounded-bl-md border border-line bg-card px-4 py-2.5 md:text-[15px]">
      {children}
    </div>
  );
  return (
    <div
      id={id}
      className={`group flex flex-col gap-0.5 ${user ? "max-w-[85%] items-end self-end" : "max-w-[92%] items-start self-start"}`}
    >
      {context && <ContextCard context={context} />}
      {quote && (
        <button
          type="button"
          onClick={() =>
            document.getElementById(`message-${quote.id}`)?.scrollIntoView({ block: "center" })
          }
          className="max-w-full truncate border-l-2 border-line px-2 text-left text-xs text-muted"
        >
          {quote.message ? quoteText(quote.message) : `message ${quote.id}`}
        </button>
      )}
      <div className={`flex max-w-full items-center gap-1 ${user ? "flex-row-reverse" : ""}`}>
        {bubble}
        {onReply && (
          <button
            type="button"
            onClick={onReply}
            aria-label="Reply"
            className="shrink-0 rounded-full p-1.5 text-muted opacity-0 hover:bg-panel focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-60"
          >
            <Reply size={14} />
          </button>
        )}
        {reaction && (
          <button
            type="button"
            onClick={reaction.toggle}
            aria-label={reaction.on ? "Remove thumbs up" : "Thumbs up"}
            aria-pressed={reaction.on}
            className={`shrink-0 rounded-full p-1.5 hover:bg-panel ${reaction.on ? "text-accent" : "text-muted opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-60"}`}
          >
            <ThumbsUp size={14} fill={reaction.on ? "currentColor" : "none"} />
          </button>
        )}
      </div>
    </div>
  );
}

/** The clicked item's snapshot stays readable after the dashboard changes. */
export function ContextCard({ context }: { context: ItemContext }) {
  const repo = repoIn(context.title);
  return (
    <details className="max-w-full rounded-lg border-l-2 border-line bg-card px-3 py-2 text-xs text-muted">
      <summary className="cursor-pointer break-words">
        <Linked text={context.title} repo={repo} />
      </summary>
      <div className="prose-chat mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words">
        <RefMarkdown repo={repo}>{context.text}</RefMarkdown>
      </div>
    </details>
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

/** The text a proposal would publish (issue, PR, or comment body), clipped for a card. */
export function proposalBody(input: Record<string, unknown>): string {
  const text = input.body ?? input.comment;
  return typeof text === "string" ? text.slice(0, 600) : "";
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
  const body = proposalBody(proposal.input);
  const repo = typeof proposal.input.repo === "string" ? proposal.input.repo : undefined;
  return (
    <div className="mr-8 max-w-[92%] self-start rounded-2xl rounded-bl-md border border-brand/50 bg-card px-4 py-3 text-sm">
      <p className="text-xs uppercase tracking-wide text-brand">
        {proposal.kind.replaceAll("_", " ")}
      </p>
      <p className="font-medium">
        <Linked text={proposal.summary} repo={repo} />
      </p>
      <TagChips tags={proposal.tags} />
      {body && (
        <p className="mt-1 whitespace-pre-wrap text-muted">
          <Linked text={body} repo={repo} />
        </p>
      )}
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
