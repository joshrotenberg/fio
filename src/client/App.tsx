import { PanelRight, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { Changes } from "../shared/changes.ts";
import type { Dashboard, Status } from "../shared/schema.ts";
import { Chat } from "./components/Chat.tsx";
import { ActivityPanels, EnvironmentPanels } from "./components/Panels.tsx";
import type { JobsView, WatchView } from "./lib/api.ts";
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
  const [jobs, setJobs] = useState<JobsView | null>(null);
  const [watch, setWatch] = useState<WatchView | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [sheet, setSheet] = useState(false);

  const load = useCallback(async (refresh = false) => {
    setRefreshing(true);
    try {
      const [s, d, j, w, c] = await Promise.all([
        api.status(),
        api.repos(refresh),
        api.jobs(),
        api.watch(),
        api.changes(refresh),
      ]);
      setStatus(s);
      setDashboard(d);
      setJobs(j);
      setWatch(w);
      setChanges(c);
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

  const environment = <EnvironmentPanels status={status} />;
  const activity = (
    <ActivityPanels
      status={status}
      dashboard={dashboard}
      changes={changes}
      jobs={jobs}
      watch={watch}
      onRefresh={() => void load(true)}
      refreshing={refreshing}
    />
  );

  return (
    <div className="flex h-full">
      <main className="order-2 flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 border-b border-line px-4 pt-[calc(env(safe-area-inset-top)+10px)] pb-2">
          <Lockup className="h-7 w-auto" />
          {status && (
            <span className="truncate text-xs text-muted">
              {status.capo.provider} / {status.capo.model}
            </span>
          )}
          <button
            type="button"
            onClick={() => setSheet(true)}
            aria-label="Open panels"
            className="ml-auto rounded-lg p-1.5 text-muted hover:text-ink md:hidden"
          >
            <PanelRight size={20} />
          </button>
        </header>
        <Chat onTurnEnd={() => void load()} />
      </main>
      {/* Keep the same panels mounted as the tablet column becomes two desktop sidebars. */}
      <div className="order-3 hidden w-80 shrink-0 overflow-y-auto border-l border-line bg-panel md:block lg:contents">
        <aside
          aria-label="Environment and context"
          className="flex flex-col gap-3 p-3 lg:order-1 lg:w-64 lg:shrink-0 lg:overflow-y-auto lg:border-r lg:border-line lg:bg-panel xl:w-72"
        >
          {environment}
        </aside>
        <aside
          aria-label="Repositories and activity"
          className="flex flex-col gap-3 px-3 pb-3 lg:order-3 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-l lg:border-line lg:bg-panel lg:pt-3 xl:w-96"
        >
          {activity}
        </aside>
      </div>
      {sheet && (
        <div className="fixed inset-0 z-10 flex md:hidden">
          <button
            type="button"
            aria-label="Close panels"
            onClick={() => setSheet(false)}
            className="absolute inset-0 bg-black/40"
          />
          <div className="relative ml-auto flex h-full w-[88%] max-w-sm flex-col overflow-y-auto bg-panel pt-[env(safe-area-inset-top)] shadow-xl">
            <div className="flex items-center justify-between px-3 pt-3">
              <span className="text-sm font-semibold">Panels</span>
              <button
                type="button"
                onClick={() => setSheet(false)}
                aria-label="Close"
                className="p-1 text-muted"
              >
                <X size={20} />
              </button>
            </div>
            <div className="flex flex-col gap-3 p-3">
              {environment}
              {activity}
            </div>
          </div>
        </div>
      )}
    </div>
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
