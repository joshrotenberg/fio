import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/server/providers/anthropic.ts";
import { ClaudeCodeProvider, conversationInput } from "../src/server/providers/claude-code.ts";
import { OpenAICompatibleProvider } from "../src/server/providers/openai.ts";
import type { ProviderMessage } from "../src/server/providers/types.ts";

const messages: ProviderMessage[] = [
  {
    role: "user",
    parts: [
      { type: "text", text: "Read these" },
      {
        type: "image",
        id: "00000000-0000-4000-8000-000000000001",
        name: "screen.png",
        media_type: "image/png",
        bytes: 10,
        data: "aW1hZ2U=",
      },
      {
        type: "document",
        id: "00000000-0000-4000-8000-000000000002",
        name: "notes.txt",
        media_type: "text/plain",
        bytes: 11,
        data: "hello world",
      },
    ],
  },
];
const events = (items: { type?: string; [key: string]: unknown }[]) =>
  new Response(
    items
      .map((item) => `${item.type ? `event: ${item.type}\n` : ""}data: ${JSON.stringify(item)}\n\n`)
      .join(""),
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  );
afterEach(() => vi.unstubAllGlobals());

describe("attachment provider payloads", () => {
  it.each(["Read these", ""])(
    "sends Anthropic attachments with message text %j",
    async (userText) => {
      let body: { messages: unknown[] } | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init: RequestInit) => {
          body = JSON.parse(String(init.body));
          return events([
            {
              type: "message_start",
              message: {
                id: "m",
                type: "message",
                role: "assistant",
                model: "fake",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ]);
        }),
      );
      const provider = new AnthropicProvider({ apiKey: "test" });
      const input: ProviderMessage[] = [
        {
          role: "user",
          parts: [{ type: "text", text: userText }, ...messages.flatMap((m) => m.parts).slice(1)],
        },
      ];
      for await (const _event of provider.stream({ system: "sys", messages: input })) {
        /* consume */
      }
      expect(body?.messages).toEqual([
        {
          role: "user",
          content: [
            ...(userText ? [{ type: "text", text: userText }] : []),
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
            },
            {
              type: "document",
              title: "notes.txt",
              source: { type: "text", media_type: "text/plain", data: "hello world" },
            },
          ],
        },
      ]);
    },
  );

  it("sends image data URLs and named text content through OpenAI-compatible chat", async () => {
    let body: { messages: unknown[] } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return events([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
      }),
    );
    const provider = new OpenAICompatibleProvider({ model: "fake" });
    for await (const _event of provider.stream({ system: "sys", messages })) {
      /* consume */
    }
    expect(body?.messages).toEqual([
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "text", text: "Read these" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
          { type: "text", text: "[Document: notes.txt]\nhello world" },
        ],
      },
    ]);
  });

  it("carries images on Claude Code stdin for both streaming and structured tool turns", async () => {
    const input = conversationInput(messages);
    expect(input.args).toEqual(["--input-format", "stream-json"]);
    const content = JSON.parse(input.stdin).message.content;
    expect(content[0].text).toContain("hello world");
    expect(content[2]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
    });
    const exec = vi.fn(async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({ structured_output: { text: "Seen", tool_calls: [] } }),
    }));
    const provider = new ClaudeCodeProvider({ exec });
    for await (const _event of provider.stream({
      system: "sys",
      messages,
      tools: [{ name: "test", description: "test", input_schema: { type: "object" } }],
    })) {
      /* consume */
    }
    expect(exec.mock.calls[0]).toBeDefined();
    const call = (exec.mock.calls as unknown[][])[0];
    expect(call?.[0]).toContain("--input-format");
    expect(call?.[3]).toBe(input.stdin);
  });
});
