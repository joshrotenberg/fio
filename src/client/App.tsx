import { ArrowLeft, MessageCircle, PanelRightClose } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { Changes } from "../shared/changes.ts";
import type { Outputs } from "../shared/outputs.ts";
import type { Dashboard, ItemContext, Status } from "../shared/schema.ts";
import { Chat } from "./components/Chat.tsx";
import { Home } from "./components/Home.tsx";
import { commitUrl } from "./components/Panels.tsx";
import { PauseButton } from "./components/PauseControl.tsx";
import { RefProvider } from "./components/Refs.tsx";
import { TagNavigation } from "./components/Tags.tsx";
import type { ActionView, JobsView, WatchView } from "./lib/api.ts";
import { AuthError, api } from "./lib/api.ts";

/** Track the visual viewport so the layout fits above the on-screen keyboard. */
function useViewportHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      document.documentElement.style.setProperty("--app-height", `${vv.height}px`);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    update();
    vv.addEventListener("resize", update);
    return () => vv.removeEventListener("resize", update);
  }, []);
}

export function App() {
  useViewportHeight();
  const [authFailed, setAuthFailed] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [outputs, setOutputs] = useState<Outputs | null>(null);
  const [jobs, setJobs] = useState<JobsView | null>(null);
  const [watch, setWatch] = useState<WatchView | null>(null);
  const [actions, setActions] = useState<ActionView[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  // The chat pane: open by default on wide screens, remembered per device.
  const [chatOpen, setChatOpen] = useState(() => {
    try {
      const saved = localStorage.getItem("fio.chat");
      if (saved) return saved === "open";
    } catch {}
    return window.matchMedia("(min-width: 1280px)").matches;
  });
  // Bumped after a write is resolved from the dashboard, so the chat reloads its cards and messages.
  const [chatSync, setChatSync] = useState(0);
  const [discussions, setDiscussions] = useState<ItemContext[]>([]);
  // "Since you were here": the previous visit, read once; this visit is saved on leaving.
  const [lastVisit] = useState(() => {
    try {
      return Number(localStorage.getItem("fio.lastVisit")) || Date.now() - 24 * 3600_000;
    } catch {
      return Date.now() - 24 * 3600_000;
    }
  });
  useEffect(() => {
    const save = () => {
      try {
        if (document.visibilityState === "hidden")
          localStorage.setItem("fio.lastVisit", String(Date.now()));
      } catch {}
    };
    document.addEventListener("visibilitychange", save);
    return () => document.removeEventListener("visibilitychange", save);
  }, []);
  const toggleChat = (open: boolean) => {
    setChatOpen(open);
    try {
      localStorage.setItem("fio.chat", open ? "open" : "closed");
    } catch {}
  };
  const discuss = (context: ItemContext) => {
    setDiscussions((items) => [...items, context]);
    toggleChat(true);
  };

  const load = useCallback(async (refresh = false) => {
    setRefreshing(true);
    try {
      const [s, d, j, w, a, c, files] = await Promise.all([
        api.status(refresh),
        api.repos(refresh),
        api.jobs(),
        api.watch(),
        api.actions(),
        api.changes(refresh),
        api.outputs().catch((e) => {
          if (e instanceof AuthError) throw e;
          return { outputs: [], error: e instanceof Error ? e.message : String(e) };
        }),
      ]);
      setStatus(s);
      setDashboard(d);
      setJobs(j);
      setWatch(w);
      setChanges(c);
      setOutputs(files);
      const seen = new Set(a.actions.map((x) => x.id));
      setActions([...a.actions, ...a.open.filter((x) => !seen.has(x.id))]);
    } catch (e) {
      if (e instanceof AuthError) setAuthFailed(true);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (location.search.includes("k=")) history.replaceState(null, "", "/");
    void load();
    const onError = (e: PromiseRejectionEvent) => {
      if (e.reason instanceof AuthError) setAuthFailed(true);
    };
    addEventListener("unhandledrejection", onError);
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      removeEventListener("unhandledrejection", onError);
      clearInterval(timer);
    };
  }, [load]);

  if (authFailed) return <SignIn />;

  // The chat button counts what waits in the chat itself: write cards to confirm.
  const needs = actions.filter((a) => a.status === "proposed").length;

  return (
    <TagNavigation
      value={{
        selected: selectedTags,
        select: (names) => {
          setSelectedTags(names);
          toggleChat(false);
        },
      }}
    >
      <RefProvider dashboard={dashboard} changes={changes}>
        <div className="flex h-full">
          {/* Home: the dashboard. Hidden on a phone while the chat pane is open. */}
          <main className={`flex min-w-0 flex-1 flex-col ${chatOpen ? "hidden md:flex" : "flex"}`}>
            <header className="flex items-center gap-3 border-b border-line px-4 pt-[calc(env(safe-area-inset-top)+10px)] pb-2">
              <Lockup className="h-7 w-auto" />
              {status?.build?.commit && (
                <a
                  href={commitUrl(status.build, status.build.commit)}
                  target="_blank"
                  rel="noreferrer"
                  title={
                    status.build.behind
                      ? `${status.build.branch} is ${status.build.behind} commits ahead`
                      : undefined
                  }
                  className={`font-mono text-xs hover:underline ${status.build.behind ? "text-wait" : "text-muted"}`}
                >
                  {status.build.commit.slice(0, 7)}
                </a>
              )}
              <PauseButton pause={status?.pause} onChange={() => void load()} />
              {!chatOpen && (
                <button
                  type="button"
                  onClick={() => toggleChat(true)}
                  aria-label="Open the chat"
                  className="relative flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-sm"
                >
                  <MessageCircle size={16} />
                  Chat
                  {needs > 0 && (
                    <span className="rounded-full bg-brand px-1.5 text-[10px] leading-4 text-white">
                      {needs}
                    </span>
                  )}
                </button>
              )}
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <Home
                status={status}
                dashboard={dashboard}
                changes={changes}
                outputs={outputs}
                jobs={jobs}
                watch={watch}
                actions={actions}
                lastVisit={lastVisit}
                onChange={() => {
                  void load();
                  setChatSync((k) => k + 1);
                }}
                onRefresh={() => void load(true)}
                refreshing={refreshing}
                onDiscuss={discuss}
              />
            </div>
          </main>
          {/* The chat: a side pane on wide screens, the whole screen on a phone. Always mounted, so
          a running turn and the scroll position survive closing it. */}
          <aside
            aria-label="Chat"
            className={`${chatOpen ? "flex" : "hidden"} w-full flex-col border-line bg-paper md:w-[26rem] md:shrink-0 md:border-l xl:w-[30rem]`}
          >
            <header className="flex items-center gap-2 border-b border-line px-3 pt-[calc(env(safe-area-inset-top)+10px)] pb-2">
              <button
                type="button"
                onClick={() => toggleChat(false)}
                aria-label="Back to the dashboard"
                className="flex items-center gap-1 rounded-lg p-1 text-sm text-muted hover:text-ink md:hidden"
              >
                <ArrowLeft size={18} /> Dashboard
              </button>
              <span className="hidden text-sm font-semibold md:inline">Chat</span>
              {status && (
                <span className="truncate text-xs text-muted">
                  {status.capo.provider} / {status.capo.model}
                </span>
              )}
              <button
                type="button"
                onClick={() => toggleChat(false)}
                aria-label="Close the chat"
                className="ml-auto hidden rounded-lg p-1.5 text-muted hover:text-ink md:block"
              >
                <PanelRightClose size={18} />
              </button>
            </header>
            <Chat
              onTurnEnd={() => void load()}
              discussion={discussions[0]}
              onDiscussed={() => setDiscussions((items) => items.slice(1))}
              visible={chatOpen}
              syncKey={chatSync}
            />
          </aside>
        </div>
      </RefProvider>
    </TagNavigation>
  );
}

/** The logo: color on light surfaces, white on dark. */
function Lockup({ className }: { className: string }) {
  return (
    <picture>
      <source srcSet="/brand/fio-lockup-white.svg" media="(prefers-color-scheme: dark)" />
      <img src="/brand/fio-lockup-color.svg" alt="fio" className={className} />
    </picture>
  );
}

function SignIn() {
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (await api.login(key)) location.replace("/");
      else setError("That key did not work. Check for a missing character and try again.");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto flex h-full max-w-sm flex-col justify-center gap-4 px-6">
      <Lockup className="h-10 w-auto self-start" />
      <p className="text-muted">Open your sign-in link, or paste the key here. Once per device.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="flex gap-2"
      >
        <input
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="Key"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-xl border border-line bg-card px-3 py-3"
        />
        <button
          type="submit"
          disabled={busy || !key.trim()}
          className="rounded-xl bg-accent px-4 font-semibold text-white disabled:opacity-50"
        >
          Sign in
        </button>
      </form>
      {error && <p className="text-sm text-bad">{error}</p>}
    </div>
  );
}
