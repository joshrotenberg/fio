import { useEffect, useState } from "react";
import { Board } from "./components/Board";
import { ContextView } from "./components/Context";
import { Conversation } from "./components/Conversation";
import { DecisionView } from "./components/Decision";
import { Nav } from "./components/Nav";
import { StreamView } from "./components/Stream";
import { Tasks } from "./components/Tasks";
import { type Route, useRoute } from "./lib/route";
import { useMedia, useOp } from "./lib/useOp";

/** Which pane has the main focus. Chat: the conversation alone. Split: the
 * conversation with the tasks rail. Board: the dashboard with the chat as a
 * pane. Remembered per device, as fio 1 does for its chat pane. */
type Focus = "chat" | "split" | "board";
const focusKey = "fio.v2.focus";

function useFocus(): [Focus, (f: Focus) => void] {
  const [focus, setFocus] = useState<Focus>(
    () => (localStorage.getItem(focusKey) as Focus | null) ?? "split",
  );
  useEffect(() => localStorage.setItem(focusKey, focus), [focus]);
  return [focus, setFocus];
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex gap-1 rounded-[10px] bg-[#E8EAEE] p-[3px]"
    >
      {options.map(([id, text]) => (
        <button
          type="button"
          key={id}
          role="tab"
          aria-selected={value === id}
          onClick={() => onChange(id)}
          className={`h-8 rounded-lg px-3 text-[13px] ${value === id ? "bg-white font-semibold shadow-sm" : "text-[#4A4F5C]"}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Detail({ route }: { route: Exclude<Route, { kind: "home" }> }) {
  switch (route.kind) {
    case "stream":
      return <StreamView id={route.id} />;
    case "decision":
      return <DecisionView id={route.id} />;
    case "context":
      return <ContextView stream={route.stream} />;
  }
}

function Desktop({ route }: { route: Route }) {
  const [focus, setFocus] = useFocus();
  const streams = useOp("stream/list", {});
  const needs = streams.data?.filter((s) => s.state === "needs-you").length ?? 0;
  const moving = streams.data?.filter((s) => s.state === "moving").length ?? 0;

  return (
    <div className="flex h-full">
      <Nav route={route} />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2.5 border-b border-line bg-panel px-6 py-3">
          <b className="text-[15px]">Everything</b>
          <span className="text-[13px] text-muted">
            {moving} {moving === 1 ? "stream" : "streams"} moving · {needs}{" "}
            {needs === 1 ? "needs" : "need"} you
          </span>
          <div className="ml-auto">
            <Segmented
              label="Focus"
              value={focus}
              onChange={setFocus}
              options={[
                ["chat", "Chat"],
                ["split", "Split"],
                ["board", "Board"],
              ]}
            />
          </div>
        </header>
        <div className="flex min-h-0 flex-1">
          {route.kind !== "home" ? (
            <Detail route={route} />
          ) : focus === "board" ? (
            <Board />
          ) : (
            <Conversation />
          )}
          {focus === "split" && <Tasks className="w-90 shrink-0 border-l border-line" />}
          {focus === "board" && (
            <div className="flex w-95 shrink-0 flex-col border-l border-line bg-panel">
              <div className="border-b border-line px-4.5 py-3.5 text-[15px] font-bold">Chat</div>
              <Conversation />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

type PhoneTab = "chat" | "tasks" | "board";

function Phone({ route }: { route: Route }) {
  const [tab, setTab] = useState<PhoneTab>("chat");
  if (route.kind !== "home")
    return (
      <div className="flex h-full flex-col">
        <Detail route={route} />
      </div>
    );
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-2.5 border-b border-line bg-panel px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3">
        <div className="flex size-7 items-center justify-center rounded-lg bg-ink text-sm font-bold text-white">
          f
        </div>
        <b>fio</b>
        <div className="ml-auto">
          <Segmented
            label="View"
            value={tab}
            onChange={setTab}
            options={[
              ["chat", "Chat"],
              ["tasks", "Tasks"],
              ["board", "Board"],
            ]}
          />
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === "chat" && <Conversation />}
        {tab === "tasks" && <Tasks className="flex-1" />}
        {tab === "board" && <Board />}
      </div>
    </div>
  );
}

export function App() {
  const route = useRoute();
  const wide = useMedia("(min-width: 1024px)");
  return wide ? <Desktop route={route} /> : <Phone route={route} />;
}
