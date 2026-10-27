// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Home } from "../src/client/components/Home.tsx";
import type { WorkerView } from "../src/shared/jobs.ts";
import { WorkerInfo } from "../src/shared/jobs.ts";
import { Status } from "../src/shared/schema.ts";
import { baseJob, dashboard, jobs, watch } from "./dashboard-fixtures.ts";

const worker: WorkerView = {
  ...WorkerInfo.parse({
    id: "mac",
    place: "local",
    kinds: ["codex"],
    max_jobs: 2,
    running: 1,
    credentials: ["gh", "codex"],
    repos: ["josh/fio"],
    tools: ["node", "mise"],
    last_seen: Date.now(),
    control_version: 1,
    details: {
      name: "Joshs-MacBook-Pro",
      platform: "darwin arm64",
      commit: "abcdef1234567890",
      started_at: Date.now() - 60_000,
      versions: { codex: "codex-cli 1.0" },
      checkouts: {
        repos: ["josh/fio"],
        worktrees: [{ repo: "josh/fio", job_id: "job-running" }],
        disk_mb: 42,
        observed_at: Date.now(),
      },
    },
  }),
  state: "busy",
  uptime_ms: 60_000,
  restart_requested_at: null,
  current_jobs: [
    {
      ...baseJob,
      id: "job-running",
      status: "running",
      elapsed_ms: 30_000,
      last_progress: {
        id: 1,
        job_id: "job-running",
        type: "progress",
        text: "Running checks",
        data: {},
        created_at: Date.now(),
      },
    },
  ],
  recent: { since: Date.now() - 86400_000, done: 3, failed: 1 },
  history: [baseJob],
  last_failure: baseJob,
  restarts: [],
};
let root: Root;
let container: HTMLDivElement;
let rows: WorkerView[];
let failRefresh = false;
let failRestart = false;
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("missing target");
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const flush = () =>
  act(async () => {
    await vi.dynamicImportSettled();
    await new Promise((r) => setTimeout(r, 0));
  });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  rows = [worker];
  failRefresh = false;
  failRestart = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/workers")
        return failRefresh
          ? Response.json({ error: "unavailable" }, { status: 503 })
          : Response.json({
              workers: rows,
              live: rows.filter((w) => w.state !== "offline").map((w) => w.id),
            });
      if (url.includes("/restart"))
        return failRestart
          ? Response.json({ error: "offline" }, { status: 409 })
          : Response.json({ requested: true });
      if (url.includes("/api/jobs/")) return Response.json({ job: baseJob, events: [] });
      return Response.json({});
    }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function render() {
  await act(async () =>
    root.render(
      <Home
        status={Status.parse({
          capo: { provider: "fake", model: "fake", tools: true },
          github: { configured: true, login: "josh" },
          repos: [],
          messages: 0,
          providers: [],
          context_tokens: 0,
          context_budget: 60_000,
        })}
        dashboard={dashboard}
        changes={null}
        jobs={{ ...jobs, workers: [worker], live: [worker.id] }}
        watch={watch}
        actions={[]}
        lastVisit={Date.now()}
        onChange={() => {}}
        onRefresh={() => {}}
        refreshing={false}
        onDiscuss={() => {}}
      />,
    ),
  );
}
const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === text);

describe("workers panel", () => {
  it("opens from the count, shows details and job reports, and requests restart", async () => {
    await render();
    expect(container.querySelector('[aria-label="Workers"]')).toBeNull();
    await click(button("1 worker"));
    // The panel is lazy-loaded; wait for the module and its first API result.
    await vi.waitFor(async () => {
      await flush();
      expect(container.querySelector('[aria-label="Workers"]')?.textContent).toContain(
        "Joshs-MacBook-Pro",
      );
    });
    const panel = container.querySelector('[aria-label="Workers"]');
    for (const text of [
      "Joshs-MacBook-Pro",
      "busy",
      "darwin arm64",
      "abcdef123456",
      "Running checks",
      "codex-cli 1.0",
      "gh: yes",
      "claude: no",
      "codex: yes",
      "sprite: no",
      "node, mise",
      "42 MB",
      "3 done",
      "1 failed",
      "failed command",
    ])
      expect(panel?.textContent).toContain(text);
    await click(panel?.querySelector('a[href="#worker-job-job-failed"]'));
    await flush();
    expect(container.querySelector("#worker-job-job-failed")?.textContent).toContain(
      "Work completed",
    );
    await click(button("Restart when idle"));
    expect(fetch).toHaveBeenCalledWith(
      "/api/workers/mac/restart",
      expect.objectContaining({ method: "POST", body: '{"request":true}' }),
    );
    expect(button("Restart requested")?.disabled).toBe(true);
    await click(button("Close workers"));
    expect(container.querySelector('[aria-label="Workers"]')).toBeNull();
    expect(document.activeElement?.textContent).toBe("1 worker");
  });
  it("surfaces load and restart errors", async () => {
    failRefresh = true;
    await render();
    await click(button("1 worker"));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("unavailable");
    await click(button("Close workers"));
    failRefresh = false;
    failRestart = true;
    await click(button("1 worker"));
    await flush();
    await click(button("Restart when idle"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
    expect(button("Restart when idle")?.disabled).toBe(false);
  });
  it("shows unknown observations for an offline legacy worker and an empty state", async () => {
    rows = [
      {
        ...worker,
        state: "offline",
        details: undefined,
        control_version: undefined,
        uptime_ms: null,
      },
    ];
    await render();
    await click(button("1 worker"));
    await flush();
    expect(container.querySelector('[aria-label="Workers"]')?.textContent).toContain(
      "platform unknown",
    );
    expect(container.querySelector('[aria-label="Workers"]')?.textContent).toContain(
      "worker offline, last known assignment",
    );
    expect(button("Restart when idle")?.disabled).toBe(true);
    await click(button("Close workers"));
    rows = [];
    await click(button("1 worker"));
    await flush();
    expect(container.querySelector('[aria-label="Workers"]')?.textContent).toContain(
      "No workers have checked in yet",
    );
  });
  it("opens a phone sheet, traps keyboard focus, and closes with Escape", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as MediaQueryList);
    await render();
    await click(button("1 worker"));
    await flush();
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(document.body.style.overflow).toBe("hidden");
    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.activeElement?.textContent).toBe("Restart when idle");
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(container.querySelector('[aria-label="Workers"]')).toBeNull();
    expect(document.body.style.overflow).toBe("");
  });
});
