// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Repos } from "../src/client/components/Panels.tsx";
import { defaultSettings, type RepoSettingsView } from "../src/shared/settings.ts";
import { repo } from "./fakes.ts";

const view = (overrides: RepoSettingsView["overrides"] = {}): RepoSettingsView => ({
  repo: "josh/snodo",
  private: false,
  settings: { ...defaultSettings(false), ...overrides },
  defaults: defaultSettings(false),
  overrides,
});

describe("repo settings page", () => {
  let root: Root;
  let host: HTMLDivElement;
  const calls: { method: string; url: string; body: unknown }[] = [];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, body });
        const next = method === "PUT" ? view({ [body.key]: body.value }) : view();
        return new Response(JSON.stringify(next), { status: 200 });
      }),
    );
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("opens from the gear, marks defaults, and saves a change at once", async () => {
    await act(async () => {
      root.render(
        <Repos
          dashboard={{ repos: [repo("snodo", { private: false })], fetched_at: 1, error: null }}
        />,
      );
    });
    await act(async () => {
      (host.querySelector('[aria-label="snodo settings"]') as HTMLButtonElement).click();
    });
    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.getAttribute("aria-label")).toBe("josh/snodo settings");
    const fix = dialog.querySelector('[aria-label="Fix failing checks"]') as HTMLElement;
    const pressed = fix.querySelector('[aria-pressed="true"]') as HTMLElement;
    expect(pressed.textContent).toBe("ask (default)");

    const actButton = [...fix.querySelectorAll("button")].find(
      (b) => b.textContent === "act",
    ) as HTMLButtonElement;
    await act(async () => actButton.click());
    expect(calls.at(-1)).toEqual({
      method: "PUT",
      url: "/api/repos/josh/snodo/settings",
      body: { key: "fix", value: "act" },
    });
    expect((fix.querySelector('[aria-pressed="true"]') as HTMLElement).textContent).toBe("act");

    const reset = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "Reset to defaults",
    ) as HTMLButtonElement;
    await act(async () => reset.click());
    expect(calls.at(-1)?.method).toBe("DELETE");
  });
});
