// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../src/client/components/Chat.tsx";
import { api, streamChat } from "../src/client/lib/api.ts";
import type { Attachment } from "../src/shared/attachments.ts";
import { Message } from "../src/shared/schema.ts";

vi.mock("../src/client/lib/api.ts", async (original) => {
  const module = await original<typeof import("../src/client/lib/api.ts")>();
  return {
    ...module,
    api: { ...module.api, messages: vi.fn(), actions: vi.fn(), status: vi.fn(), upload: vi.fn() },
    streamChat: vi.fn(),
  };
});
const image: Attachment = {
  type: "image",
  id: "00000000-0000-4000-8000-000000000001",
  name: "screen.png",
  media_type: "image/png",
  bytes: 100,
};
const doc: Attachment = {
  type: "document",
  id: "00000000-0000-4000-8000-000000000002",
  name: "notes.txt",
  media_type: "text/plain",
  bytes: 10,
};
const stored = Message.parse({
  id: 1,
  role: "user",
  parts: [image, doc],
  provider: null,
  model: null,
  input_tokens: null,
  output_tokens: null,
  created_at: 1,
});
let root: Root;
let container: HTMLDivElement;
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const button = (name: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
async function choose(files: File[]) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await act(async () => {
    input?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}
async function click(name: string) {
  await act(async () => {
    button(name)?.click();
  });
  await flush();
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  vi.mocked(api.messages).mockResolvedValue({ messages: [] });
  vi.mocked(api.actions).mockResolvedValue({ actions: [], open: [] });
  vi.mocked(api.status).mockResolvedValue({ turn: null } as Awaited<ReturnType<typeof api.status>>);
  vi.mocked(api.upload).mockImplementation(async (file) => ({
    attachment: file.name.endsWith("png") ? image : doc,
  }));
  vi.mocked(streamChat).mockResolvedValue();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Chat />);
  });
  await flush();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("composer attachments", () => {
  it("previews, removes, and sends attachments without text, then renders stored parts", async () => {
    expect(button("Send")?.disabled).toBe(true);
    await choose([new File(["png"], "screen.png"), new File(["text"], "notes.txt")]);
    expect(container.querySelector('img[alt="screen.png"]')).not.toBeNull();
    expect(container.textContent).toContain("notes.txt");
    await click("Remove notes.txt");
    expect(container.textContent).not.toContain("notes.txt");
    vi.mocked(api.messages).mockResolvedValue({ messages: [stored] });
    await click("Send");
    expect(vi.mocked(streamChat).mock.calls[0]?.[0]).toEqual({
      text: "",
      reply_to: undefined,
      attachments: [image.id],
    });
    expect(button("Remove screen.png")).toBeNull();
    expect(
      container.querySelector('a[href="/api/uploads/00000000-0000-4000-8000-000000000002"]')
        ?.textContent,
    ).toContain("notes.txt");
    expect(container.querySelector('img[alt="screen.png"]')).not.toBeNull();
  });

  it("blocks send during upload and retains attachments when chat rejects a request", async () => {
    let resolve: ((value: { attachment: Attachment }) => void) | undefined;
    vi.mocked(api.upload).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    await choose([new File(["png"], "screen.png")]);
    expect(button("Send")?.disabled).toBe(true);
    expect(button("Attach files")?.disabled).toBe(true);
    expect(container.textContent).toContain("Uploading attachments");
    await act(async () => {
      resolve?.({ attachment: image });
    });
    vi.mocked(streamChat).mockRejectedValueOnce(new Error("Chat unavailable"));
    await click("Send");
    expect(container.textContent).toContain("Chat unavailable");
    expect(button("Remove screen.png")).not.toBeNull();
    expect(button("Send")?.disabled).toBe(false);
    await click("Send");
    expect(vi.mocked(streamChat).mock.calls[1]?.[0].attachments).toEqual([image.id]);
  });

  it("reports invalid uploads and rejects selections over the count limit", async () => {
    vi.mocked(api.upload).mockRejectedValueOnce(new Error("Choose a UTF-8 text file."));
    await choose([new File(["bad"], "bad.pdf")]);
    expect(container.textContent).toContain("Choose a UTF-8 text file.");
    expect(button("Send")?.disabled).toBe(true);
    await choose(Array.from({ length: 5 }, (_, i) => new File(["x"], `${i}.txt`)));
    expect(container.textContent).toContain("Attach up to 4 files");
    expect(api.upload).toHaveBeenCalledTimes(1);
  });
});
