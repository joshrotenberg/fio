// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Research } from "../src/client/components/Research.tsx";
import type { JobsView, ResearchView } from "../src/client/lib/api.ts";
import type { ResearchDocument } from "../src/shared/research.ts";
import { baseJob, jobs } from "./dashboard-fixtures.ts";

const now = Date.now();
const doc = (o: Partial<ResearchDocument>): ResearchDocument => ({
  name: "otp",
  question: "OTP on Sprites?",
  project: "josh/fio",
  status: "answered",
  superseded_by: "",
  links: [],
  record_id: "r1",
  revisions: 2,
  created_at: now - 3600_000,
  updated_at: now - 60_000,
  ...o,
});
const list = [
  doc({
    name: "open-one",
    question: "Is campo fast?",
    project: "josh/campo",
    status: "open",
    revisions: 0,
  }),
  doc({}),
  doc({ name: "old", question: "Old question", status: "superseded", superseded_by: "otp" }),
];
const view = (job: ResearchView["job"] = null): ResearchView => ({
  ...doc({ links: ["josh/fio#72"] }),
  revisions: [
    {
      research_name: "otp",
      n: 1,
      prompt: "OTP on Sprites?",
      text: "## Answer\n\nFirst take.",
      job_id: "",
      created_at: now - 3600_000,
    },
    {
      research_name: "otp",
      n: 2,
      prompt: "At five nodes?",
      text: "## Answer\n\nUnder a dollar a day.",
      job_id: "job-12345678",
      created_at: now - 60_000,
    },
  ],
  job,
});

let root: Root;
let container: HTMLDivElement;
let posts: { url: string; body: unknown }[];
let refuse: string | null;
let job: ResearchView["job"];
let listUrls: string[];
/** Search requests held until the test resolves them, by query, to answer out of order. */
let held: Map<string, () => void> | null;
const flush = () => act(async () => new Promise((r) => setTimeout(r, 300)));
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("missing target");
  await act(async () => (el as HTMLElement).click());
};
const button = (text: RegExp) =>
  [...container.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""));
const type = async (el: Element | null, value: string) => {
  if (!el) throw new Error("missing input");
  await act(async () => {
    const proto = Object.getPrototypeOf(el);
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  posts = [];
  refuse = null;
  job = null;
  listUrls = [];
  held = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/follow-up")) {
        posts.push({ url, body: JSON.parse(String(init?.body)) });
        if (refuse) return Response.json({ error: refuse }, { status: 409 });
        job = { id: "job-abcdef12", status: "queued", mode: "write-up" };
        return Response.json({ job: job.id, kind: "subagent", status: "queued" });
      }
      if (url.startsWith("/api/research/otp")) return Response.json(view(job));
      if (url.startsWith("/api/research?")) {
        listUrls.push(url);
        const params = new URL(url, "http://x").searchParams;
        const q = params.get("q");
        const project = params.get("project");
        const rows = list.filter(
          (d) => (!q || d.question.includes(q)) && (!project || d.project === project),
        );
        if (q && held) {
          const wait = held;
          await new Promise<void>((resolve) => wait.set(q, resolve));
        }
        return Response.json({ research: rows });
      }
      return Response.json({});
    }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(o: { jobs?: JobsView; project?: string } = {}) {
  await act(async () =>
    root.render(
      <Research jobs={o.jobs ?? null} repos={["josh/fio", "josh/campo"]} project={o.project} />,
    ),
  );
  await flush();
}

describe("research on home", () => {
  it("lists open questions first and leaves superseded ones to a search", async () => {
    await render();
    const rows = [...container.querySelectorAll("button[aria-expanded]")].map((b) => b.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/Is campo fast\?.*open, 0 revisions/);
    expect(rows[1]).toMatch(/OTP on Sprites\?.*answered, 2 revisions/);
    expect(container.textContent).toContain("1 open, 1 answered");

    await type(container.querySelector('input[aria-label="Search research"]'), "Old");
    await flush();
    expect(container.textContent).toContain("Old question");
    expect(container.textContent).toContain("0 open, 0 answered, 1 superseded");
  });

  it("applies the repo filter to the project and shows a running job", async () => {
    await render({
      project: "josh/fio",
      jobs: {
        ...jobs,
        jobs: [{ ...baseJob, id: "j1", status: "running", input: { research: "otp" } }],
      },
    });
    expect(container.textContent).not.toContain("Is campo fast?");
    expect(button(/OTP on Sprites/)?.textContent).toContain("job running");
  });

  it("opens a document, reads an earlier revision, and starts a follow-up", async () => {
    await render();
    await click(button(/OTP on Sprites/));
    await flush();
    expect(container.textContent).toContain("Under a dollar a day.");
    expect(container.textContent).toContain("Revision 2 of 2");
    expect(
      [...container.querySelectorAll("a")].find((a) => a.textContent === "josh/fio#72")?.href,
    ).toMatch(/github\.com\/josh\/fio\/(issues|pull)\/72/);

    await click(button(/^1\. .*OTP on Sprites\?/));
    expect(container.textContent).toContain("First take.");
    expect(container.textContent).toContain("written in the chat");

    expect(button(/^Run again$/)).toBeDefined();
    await type(container.querySelector('textarea[aria-label="Follow-up"]'), "What about ten?");
    await click(button(/^Follow up$/));
    await flush();
    expect(posts).toEqual([
      {
        url: "/api/research/otp/follow-up",
        body: { follow_up: "What about ten?", mode: "write-up" },
      },
    ]);
    expect(container.textContent).toContain("A write-up job is queued on this document");
    expect(container.querySelector('textarea[aria-label="Follow-up"]')).toBeNull();
  });

  it("sends a read with its repo and shows a refusal", async () => {
    refuse = "job 12345678 is already running on otp";
    await render();
    await click(button(/OTP on Sprites/));
    await flush();
    await type(container.querySelector('select[aria-label="Mode"]'), "read");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Repo"]')?.value).toBe(
      "josh/fio",
    );
    await click(button(/^Run again$/));
    await flush();
    expect(posts[0]?.body).toEqual({ follow_up: "", mode: "read", repo: "josh/fio" });
    expect(container.textContent).toContain("job 12345678 is already running on otp");
  });

  it("asks the server for the filtered repo, so its limit applies after the filter", async () => {
    await render({ project: "josh/campo" });
    expect(listUrls.at(-1)).toContain("&project=josh%2Fcampo");
    expect(container.textContent).toContain("Is campo fast?");
    expect(container.textContent).not.toContain("OTP on Sprites?");
  });

  it("keeps the newest search's results when an older search answers last", async () => {
    await render();
    held = new Map();
    const search = container.querySelector('input[aria-label="Search research"]');
    await type(search, "OTP");
    await flush();
    await type(search, "Old");
    await flush();
    expect([...held.keys()]).toEqual(["OTP", "Old"]);
    await act(async () => held?.get("Old")?.());
    await flush();
    await act(async () => held?.get("OTP")?.());
    await flush();
    expect(container.textContent).toContain("Old question");
    expect(container.textContent).not.toContain("OTP on Sprites?");
  });
});
