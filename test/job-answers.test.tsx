// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JobRow } from "../src/client/components/JobsPanel.tsx";
import { api } from "../src/client/lib/api.ts";
import { JobResult } from "../src/shared/jobs.ts";
import { baseJob } from "./dashboard-fixtures.ts";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows the recommended answer first as primary and submits its original value", async () => {
  const value = "open follow-up issues for each gap";
  const job = {
    ...baseJob,
    result: JobResult.parse({
      attention: [
        {
          id: "choice",
          kind: "choice",
          text: "How should we proceed?",
          options: ["approve as is", value],
          recommended: value,
        },
      ],
    }),
  };
  vi.spyOn(api, "job").mockResolvedValue({ job, events: [] });
  const answer = vi.spyOn(api, "answer").mockResolvedValue(job);
  await act(async () => root.render(<JobRow job={job} initiallyOpen />));

  const buttons = [...container.querySelectorAll<HTMLButtonElement>("dl button")];
  expect(buttons.map((b) => b.textContent)).toEqual([
    "Open follow-up issues for each gap",
    "Approve as is",
  ]);
  expect(buttons.filter((b) => b.classList.contains("bg-accent"))).toEqual([buttons[0]]);
  expect(buttons[0]?.classList.contains("max-md:basis-full")).toBe(true);
  expect(buttons[1]?.classList.contains("max-md:basis-full")).toBe(false);

  await act(async () => buttons[0]?.click());
  expect(answer).toHaveBeenCalledWith(job.id, "choice", value);
  expect(container.querySelector("dl")?.textContent).toContain(`answered: ${value}`);
  expect(container.querySelectorAll("dl button")).toHaveLength(0);
});
