// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/client/App.tsx";
import { Chat } from "../src/client/components/Chat.tsx";
import { DISCUSS_PROMPT } from "../src/client/lib/discussion.ts";
import { type ChatRequest, ItemContext, Message, Status } from "../src/shared/schema.ts";
import { actions, dashboard, jobs, watch } from "./dashboard-fixtures.ts";

let root: Root;
let container: HTMLDivElement;
let messages: Message[];
let requests: ChatRequest[];
let hold = false;
let conflict = false;
let reject = false;
let pending: ReadableStreamDefaultController<Uint8Array> | undefined;
const encoder = new TextEncoder();
const event = (name: string, data: unknown) =>
  encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
const finish = () => {
  pending?.enqueue(event("done", null));
  pending?.close();
  pending = undefined;
};
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("Missing click target");
  await act(async () => {
    (el as HTMLElement).click();
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  localStorage.setItem("fio.chat", "closed");
  messages = [];
  requests = [];
  hold = false;
  conflict = false;
  reject = false;
  pending = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/chat" && init?.method === "POST") {
        const request = JSON.parse(init.body as string) as ChatRequest;
        requests.push(request);
        if (reject) {
          reject = false;
          return Response.json({ error: "Chat unavailable" }, { status: 503 });
        }
        if (conflict) {
          conflict = false;
          return Response.json({}, { status: 409 });
        }
        const message = Message.parse({
          id: messages.length + 1,
          role: "user",
          parts: [{ type: "text", text: request.text }],
          context: request.context,
          reply_to: request.reply_to,
          provider: null,
          model: null,
          input_tokens: null,
          output_tokens: null,
          created_at: Date.now(),
        });
        messages.push(message);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(event("user", { type: "user", message }));
              if (hold) pending = controller;
              else {
                controller.enqueue(event("done", null));
                controller.close();
              }
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === "/api/chat/stream")
        return new Response(
          new ReadableStream({
            start(controller) {
              pending = controller;
            },
          }),
        );
      if (path === "/api/status")
        return Response.json(
          Status.parse({
            turn: null,
            capo: { provider: "fake", model: "fake-1", tools: true },
            providers: [{ id: "fake", model: "fake-1", configured: true, last_latency_ms: 12 }],
            github: { configured: true, login: "josh", scopes: ["repo"] },
            repos: ["josh/fio"],
            messages: 0,
            context_tokens: 44_500,
            context_budget: 60_000,
          }),
        );
      if (path === "/api/outputs")
        return Response.json({
          outputs: [
            {
              path: "notes/decision.md",
              bytes: 42,
              updated_at: Date.now(),
              download_url: "/api/outputs/download?path=notes%2Fdecision.md",
            },
          ],
          error: null,
        });
      if (path.startsWith("/api/records")) return Response.json({ records: [], total: 0 });
      if (path === "/api/repos") return Response.json(dashboard);
      if (path.startsWith("/api/jobs")) return Response.json(jobs);
      if (path === "/api/watch") return Response.json(watch);
      if (path.startsWith("/api/changes"))
        return Response.json({ changes: [], fetched_at: Date.now() });
      if (path === "/api/actions") return Response.json({ actions, open: [] });
      if (path.startsWith("/api/messages")) return Response.json({ messages });
      throw new Error(`Unexpected request: ${path}`);
    }),
  );
});
afterEach(async () => {
  finish();
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("dashboard discussions", () => {
  it("loads connectors and output downloads into the dashboard details", async () => {
    await act(async () => root.render(<App />));
    await flush();
    await click(
      Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith("Details:"),
      ),
    );
    await flush();
    expect(container.textContent).toContain("Connectors");
    expect(container.textContent).toContain("Login: josh");
    expect(container.textContent).toContain("Scopes: repo");
    expect(container.textContent).toContain("12 ms");
    expect(container.textContent).toContain("Outputs");
    expect(container.querySelector("a[download]")?.getAttribute("href")).toBe(
      "/api/outputs/download?path=notes%2Fdecision.md",
    );
    expect(fetch).toHaveBeenCalledWith("/api/outputs", expect.anything());
  });

  it("keeps a failed request's context available for a retry", async () => {
    reject = true;
    await act(async () => root.render(<App />));
    await flush();
    await click(container.querySelector('main button[aria-label="Chat about this"]'));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Chat unavailable");
    expect(container.querySelector('[aria-label="Chat"] details summary')?.textContent).toBe(
      requests[0]?.context?.title,
    );
    await click(
      Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Retry discussion",
      ),
    );
    await flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(messages).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("starts a context turn from every item icon and opens the chat pane", async () => {
    await act(async () => root.render(<App />));
    await flush();
    // The note from a job (a discuss item with nothing to choose) starts folded away.
    await click(
      Array.from(container.querySelectorAll("main button")).find((b) =>
        b.textContent?.startsWith("Show notes from jobs"),
      ),
    );
    await flush();
    const icons = Array.from(
      container.querySelectorAll('main button[aria-label="Chat about this"]'),
    );
    // Four attention items; one card for josh/fio#3 (the waiting write, with the failed write
    // and the failed job as lines under it); a proposal; a PR and running job; the repository
    // and its PR; then a completed write and job.
    expect(icons).toHaveLength(12);
    const text = container.querySelector("main")?.textContent ?? "";
    expect(text).toContain("comment failed, just now: 403 denied");
    expect(text).toContain("codex failed, just now: failed command");
    // The health line counts the failed write with the failed job, as the cards do.
    expect(text).toContain("2 failed today");
    expect(text).toContain("context 45k of 60k");
    expect(
      Array.from(container.querySelectorAll("main button")).filter((b) => b.textContent === "Done"),
    ).toHaveLength(4);
    // The choice recommends B: it is the one primary answer, ahead of A in its row.
    const primary = Array.from(container.querySelectorAll("main button.bg-accent")).filter(
      (b) => b.textContent === "B",
    );
    expect(primary).toHaveLength(1);
    expect(primary[0]?.nextElementSibling?.textContent).toBe("A");
    for (const icon of icons) {
      await click(icon);
      await flush();
      expect(container.querySelector('aside[aria-label="Chat"]')?.classList.contains("flex")).toBe(
        true,
      );
    }
    expect(requests).toHaveLength(12);
    for (const request of requests) {
      expect(request.text).toBe(DISCUSS_PROMPT);
      expect(ItemContext.safeParse(request.context).success).toBe(true);
      expect(request.context?.text).toContain("josh/fio");
    }
    const contexts = requests.map((r) => r.context?.text).join("\n");
    for (const text of [
      "full error details",
      "Comment body",
      "403 denied",
      "needs a decision",
      "PR description",
      "Done: Work completed",
      "Kept the API",
      "Which approach?",
    ])
      expect(contexts).toContain(text);
    expect(container.querySelectorAll('[aria-label="Chat"] details summary')).toHaveLength(12);
    expect(
      container.querySelector('details a[href="https://github.com/josh/fio/pull/7"]'),
    ).not.toBeNull();
    // The failed job has no separate Discuss button. Only the attention item retains one.
    expect(
      Array.from(container.querySelectorAll("main button")).filter(
        (b) => b.textContent === "Discuss",
      ),
    ).toHaveLength(1);
    expect(container.querySelector("main")?.classList.contains("hidden")).toBe(true);
    expect(container.querySelector("main")?.classList.contains("md:flex")).toBe(true);
    expect(container.querySelector('aside[aria-label="Chat"]')?.classList.contains("w-full")).toBe(
      true,
    );
    // Stored snapshots are rendered again after remounting the chat.
    await act(async () => root.render(<Chat />));
    await flush();
    expect(container.querySelectorAll("details summary")).toHaveLength(12);
  });

  it("queues clicks during a running turn and preserves the composer's draft", async () => {
    hold = true;
    await act(async () => root.render(<App />));
    await flush();
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("Missing composer");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "My unsent message",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const icons = container.querySelectorAll('main button[aria-label="Chat about this"]');
    await click(icons[0]);
    await flush();
    await click(icons[1]);
    await flush();
    expect(requests).toHaveLength(1);
    expect(textarea.value).toBe("My unsent message");
    hold = false;
    await act(async () => finish());
    await flush();
    await flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.context?.text).not.toBe(requests[0]?.context?.text);
    expect(textarea.value).toBe("My unsent message");
  });

  it("retries the item after attaching to a turn started on another device", async () => {
    conflict = true;
    await act(async () => root.render(<App />));
    await flush();
    await click(container.querySelector('main button[aria-label="Chat about this"]'));
    await flush();
    expect(requests).toHaveLength(1);
    await act(async () => finish());
    await flush();
    await flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(messages).toHaveLength(1);
  });
});

const storedMessage = (id: number, role: "user" | "assistant", text: string, extra = {}) =>
  Message.parse({
    id,
    role,
    parts: [{ type: "text", text }],
    provider: null,
    model: null,
    input_tokens: null,
    output_tokens: null,
    created_at: Date.now(),
    ...extra,
  });

describe("chat turn failures", () => {
  it("retries the same message with attachments, reply and context, preserving the draft", async () => {
    const attachment = {
      type: "image",
      id: "00000000-0000-4000-8000-000000000001",
      name: "screen.png",
      media_type: "image/png",
      bytes: 12,
    };
    const context = { title: "A pull request", text: "josh/fio#5" };
    messages = [
      storedMessage(1, "user", "look at this", {
        parts: [{ type: "text", text: "look at this" }, attachment],
        reply_to: 42,
        context,
      }),
      storedMessage(2, "assistant", "(the turn failed: spawn E2BIG)"),
    ];
    await act(async () => root.render(<Chat />));
    await flush();
    const row = container.querySelector('[role="alert"]');
    expect(row?.textContent).toContain("Message too large for the provider process");
    expect(row?.querySelector("svg")).not.toBeNull();
    expect(container.textContent).not.toContain("(the turn failed:");
    const textarea = container.querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "Unsent draft",
      );
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    hold = true;
    await click(row?.querySelector("button"));
    expect(requests).toEqual([
      {
        text: "look at this",
        attachments: [attachment.id],
        reply_to: 42,
        context,
      },
    ]);
    expect(textarea?.value).toBe("Unsent draft");
    expect((container.querySelector('[role="alert"] button') as HTMLButtonElement).disabled).toBe(
      true,
    );
    const failed = storedMessage(4, "assistant", "(the turn failed: unavailable)", {
      parts: [{ type: "text", text: "(the turn failed: unavailable)", turn_error: "unavailable" }],
    });
    messages.push(failed);
    await act(async () => {
      pending?.enqueue(event("assistant", { type: "assistant", message: failed }));
      finish();
    });
    await flush();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(container.querySelectorAll('[role="alert"]')[1]?.textContent).toContain("unavailable");
  });

  it("collapses identical failures and retry prompts into one row with a count", async () => {
    messages = [
      storedMessage(1, "user", "hello"),
      storedMessage(2, "assistant", "(the turn failed: overloaded)"),
      storedMessage(3, "user", "hello"),
      storedMessage(4, "assistant", "(the turn failed: overloaded)"),
      storedMessage(5, "user", "hello"),
      storedMessage(6, "assistant", "(the turn failed: overloaded)"),
    ];
    await act(async () => root.render(<Chat />));
    await flush();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).toContain("3 attempts");
    expect(container.querySelectorAll("[id^=message-]")).toHaveLength(1);
    await click(container.querySelector('[role="alert"] button'));
    expect(requests).toEqual([{ text: "hello" }]);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(3);
  });

  it("keeps partial replies, different requests, different errors and stopped turns separate", async () => {
    messages = [
      storedMessage(1, "user", "first"),
      storedMessage(2, "assistant", "Partial reply\n\n(the turn failed: overloaded)"),
      storedMessage(3, "user", "first"),
      storedMessage(4, "assistant", "(the turn failed: overloaded)"),
      storedMessage(5, "user", "second"),
      storedMessage(6, "assistant", "(the turn failed: overloaded)"),
      storedMessage(7, "user", "second"),
      storedMessage(8, "assistant", "(the turn failed: unavailable)"),
      storedMessage(9, "user", "second"),
      storedMessage(10, "assistant", "(stopped before the reply finished)"),
    ];
    await act(async () => root.render(<Chat />));
    await flush();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(4);
    expect(container.textContent).toContain("Partial reply");
    expect(container.textContent).toContain("(stopped before the reply finished)");
    expect(container.textContent).not.toContain("attempts");
  });

  it("reloads persisted failures and supports attachment-only retries", async () => {
    const attachment = {
      type: "document",
      id: "00000000-0000-4000-8000-000000000001",
      name: "note.txt",
      media_type: "text/plain",
      bytes: 12,
    };
    messages = [storedMessage(1, "user", "", { parts: [attachment] })];
    await act(async () => root.render(<Chat />));
    await flush();
    const failure = storedMessage(2, "assistant", "(the turn failed: unavailable)", {
      parts: [{ type: "text", text: "(the turn failed: unavailable)", turn_error: "unavailable" }],
    });
    messages.push(failure);
    // An external update reloads the same persisted failure that stream events carry.
    await act(async () => root.render(<Chat syncKey={1} />));
    await flush();
    await click(container.querySelector('[role="alert"] button'));
    expect(requests).toEqual([{ text: "", attachments: [attachment.id] }]);
  });
});
