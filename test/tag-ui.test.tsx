// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Home } from "../src/client/components/Home.tsx";
import { api } from "../src/client/lib/api.ts";
import type { TagHit, TagView } from "../src/shared/tags.ts";
import { actions, dashboard, jobs, watch } from "./dashboard-fixtures.ts";

let root: Root;
let container: HTMLDivElement;
const item = (key: string, kind: string, project: string): TagHit => ({
  key,
  kind,
  project,
  title: key,
  text: "Stored text",
  updated_at: Date.now(),
  tags: ["sprites"],
  url: null,
  matched: 1,
  score: 1,
});
const view = (selected: string[]): TagView => ({
  tags: [{ name: "sprites", aliases: ["sprite"], description: "Fly compute", items: 3 }],
  selected,
  neighbors: selected.length ? [{ name: "elixir", weight: 2, relation: "related" }] : [],
  items: selected.length
    ? [
        item("research-note", "research", "josh/fio"),
        item("queue-job", "job", "josh/fio"),
        item("other-repo-note", "research", "josh/other"),
      ]
    : [],
  pending: 1,
  failed: 0,
});
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const click = async (target: Element | undefined) => {
  if (!target) throw new Error("missing button");
  await act(async () => {
    (target as HTMLElement).click();
  });
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(api, "tags").mockImplementation(async (selected = []) => view(selected));
  vi.spyOn(api, "research").mockResolvedValue({ research: [] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the tag view from an item chip and combines repo, item kind, and graph depth filters", async () => {
  await act(async () =>
    root.render(
      <Home
        status={null}
        dashboard={dashboard}
        changes={null}
        jobs={{ ...jobs, jobs: jobs.jobs.map((j) => ({ ...j, tags: ["sprites"] })) }}
        watch={watch}
        actions={actions}
        lastVisit={Date.now()}
        onChange={() => {}}
        onRefresh={() => {}}
        refreshing={false}
        onDiscuss={() => {}}
      />,
    ),
  );
  await click(button("sprites"));
  expect(container.querySelector('[aria-label="Tag view"]')).not.toBeNull();
  expect(container.textContent).toContain("Fly compute (also sprite)");
  expect(container.textContent).toContain("research (2)");
  expect(container.textContent).toContain("job (1)");
  expect(container.textContent).toContain("elixir");
  await click(button("job"));
  expect(container.textContent).toContain("queue-job");
  expect(container.textContent).not.toContain("research-note");
  await click(button("All kinds"));
  // The repo chip contains a nested RepoTag, so find it by its visible name.
  await click([...container.querySelectorAll("button")].find((b) => b.textContent === "fio"));
  expect(container.textContent).toContain("research-note");
  expect(container.textContent).not.toContain("other-repo-note");
  const depth = container.querySelector('[aria-label="Expansion depth"]') as HTMLSelectElement;
  await act(async () => {
    depth.value = "1";
    depth.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(api.tags).toHaveBeenLastCalledWith(["sprites"], 1);
  await click(button("elixir"));
  expect(api.tags).toHaveBeenLastCalledWith(["elixir"], 1);
});
