import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Providers } from "../src/server/providers/index.ts";
import { OpenAICompatibleProvider, toMessages } from "../src/server/providers/openai.ts";
import type { ProviderMessage, StreamEvent } from "../src/server/providers/types.ts";
import { ProviderError } from "../src/server/providers/types.ts";

const sseResponse = (chunks: unknown[], split = 7, done = true) => {
  const text = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}${done ? "data: [DONE]\n\n" : ""}`;
  // Cut the stream at odd places so lines arrive in pieces, as they do over a network.
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += split) c.enqueue(bytes.slice(i, i + split));
      c.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
};

const stubFetch = (respond: () => Response) => {
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => respond());
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

const bodyOf = (fetch: ReturnType<typeof stubFetch>) =>
  JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

const collect = async (it: AsyncIterable<StreamEvent>) => {
  const out: StreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

const tools = [
  {
    name: "list_issues",
    description: "Lists issues",
    input_schema: { type: "object", properties: { repo: { type: "string" } } },
  },
];

describe("toMessages", () => {
  it("maps text, tool calls, and tool results to chat completions messages", () => {
    const history: ProviderMessage[] = [
      { role: "user", parts: [{ type: "text", text: "what is open?" }] },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Looking." },
          { type: "tool_call", id: "c1", name: "list_issues", input: { repo: "josh/fio" } },
          { type: "tool_call", id: "c2", name: "list_pulls", input: {} },
        ],
      },
      {
        role: "user",
        parts: [
          {
            type: "tool_result",
            call_id: "c1",
            name: "list_issues",
            content: "[]",
            is_error: false,
          },
          {
            type: "tool_result",
            call_id: "c2",
            name: "list_pulls",
            content: "boom",
            is_error: true,
          },
        ],
      },
      { role: "assistant", parts: [{ type: "text", text: "Nothing open." }] },
    ];
    expect(toMessages("sys", history)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "what is open?" },
      {
        role: "assistant",
        content: "Looking.",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "list_issues", arguments: '{"repo":"josh/fio"}' },
          },
          { id: "c2", type: "function", function: { name: "list_pulls", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "[]" },
      { role: "tool", tool_call_id: "c2", content: "Error: boom" },
      { role: "assistant", content: "Nothing open." },
    ]);
  });

  it("sends null content for an assistant turn that is only tool calls", () => {
    const out = toMessages("", [
      { role: "assistant", parts: [{ type: "tool_call", id: "c", name: "x", input: {} }] },
    ]);
    expect(out).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c", type: "function", function: { name: "x", arguments: "{}" } }],
      },
    ]);
  });
});

describe("OpenAICompatibleProvider.stream", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the conversation and tools, and streams text then assembled tool calls", async () => {
    const fetch = stubFetch(() =>
      sseResponse([
        { choices: [{ delta: { role: "assistant", content: "Look" } }] },
        { choices: [{ delta: { content: "ing." } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_a",
                    type: "function",
                    function: { name: "list_issues", arguments: "" },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"repo":' } }] } }],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: '"josh/fio"}' } }] } },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } },
      ]),
    );
    const p = new OpenAICompatibleProvider({
      baseUrl: "https://api.example.com/v1/",
      apiKey: "sk-test",
      model: "gpt-test",
      maxTokensParam: "max_completion_tokens",
    });
    const events = await collect(
      p.stream({
        system: "sys",
        messages: [{ role: "user", parts: [{ type: "text", text: "go" }] }],
        tools,
        max_tokens: 500,
      }),
    );
    expect(events).toEqual([
      { type: "text", text: "Look" },
      { type: "text", text: "ing." },
      { type: "tool_call", id: "call_a", name: "list_issues", input: { repo: "josh/fio" } },
      { type: "done", stop: "tool_calls", usage: { input_tokens: 120, output_tokens: 30 } },
    ]);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.example.com/v1/chat/completions");
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer sk-test" });
    expect(bodyOf(fetch)).toEqual({
      model: "gpt-test",
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 500,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "go" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "list_issues",
            description: "Lists issues",
            parameters: tools[0]?.input_schema,
          },
        },
      ],
    });
  });

  it("treats tool calls as a tool_calls stop even when the server says stop", async () => {
    stubFetch(() =>
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 1, function: { name: "b", arguments: "{}" } },
                  { index: 0, function: { name: "a", arguments: "not json" } },
                ],
              },
              finish_reason: "stop",
            },
          ],
        },
      ]),
    );
    const p = new OpenAICompatibleProvider({
      id: "local",
      baseUrl: "http://m:11434/v1",
      model: "q",
    });
    const events = await collect(
      p.stream({ system: "", messages: [{ role: "user", parts: [{ type: "text", text: "x" }] }] }),
    );
    expect(events).toEqual([
      { type: "tool_call", id: "call_0", name: "a", input: {} },
      { type: "tool_call", id: "call_1", name: "b", input: {} },
      { type: "done", stop: "tool_calls", usage: { input_tokens: 0, output_tokens: 0 } },
    ]);
  });

  it("throws on an in-band error payload instead of releasing partial tool calls", async () => {
    const call = {
      tool_calls: [{ index: 0, id: "c1", function: { name: "t", arguments: '{"a":' } }],
    };
    stubFetch(() =>
      sseResponse([
        { choices: [{ delta: call }] },
        { error: { message: "model server failed", type: "server_error" } },
      ]),
    );
    const seen: StreamEvent[] = [];
    const run = async () => {
      for await (const e of new OpenAICompatibleProvider({ model: "m" }).stream({
        system: "",
        messages: [],
      })) {
        seen.push(e);
      }
    };
    await expect(run()).rejects.toThrow(/model server failed/);
    expect(seen).toEqual([]);
  });

  it("rejects a stream that ends before the turn finished", async () => {
    const p = new OpenAICompatibleProvider({ model: "m" });
    const call = {
      tool_calls: [{ index: 0, id: "c1", function: { name: "t", arguments: '{"r":' } }],
    };
    stubFetch(() => sseResponse([{ choices: [{ delta: call }] }], 7, false));
    const events: StreamEvent[] = [];
    await expect(
      (async () => {
        for await (const e of p.stream({ system: "", messages: [] })) events.push(e);
      })(),
    ).rejects.toBeInstanceOf(ProviderError);
    expect(events.some((e) => e.type === "tool_call" || e.type === "done")).toBe(false);

    stubFetch(() => sseResponse([{ choices: [{ delta: { content: "par" } }] }], 7, false));
    await expect(collect(p.stream({ system: "", messages: [] }))).rejects.toThrow(
      /before the turn/,
    );
  });

  it("accepts a stream that finishes without [DONE]", async () => {
    stubFetch(() =>
      sseResponse([{ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }], 7, false),
    );
    const events = await collect(
      new OpenAICompatibleProvider({ model: "m" }).stream({ system: "", messages: [] }),
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stop: "end" });
  });

  it("keeps streamed refusal text and reports a refusal stop", async () => {
    stubFetch(() =>
      sseResponse([
        { choices: [{ delta: { refusal: "I can't " } }] },
        { choices: [{ delta: { refusal: "help." }, finish_reason: "stop" }] },
      ]),
    );
    const events = await collect(
      new OpenAICompatibleProvider({ model: "m" }).stream({ system: "", messages: [] }),
    );
    expect(
      events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text),
    ).toEqual(["I can't ", "help."]);
    expect(events.at(-1)).toMatchObject({ type: "done", stop: "refusal" });
  });

  it("sends no key or tools when there are none, and maps length to max_tokens", async () => {
    const fetch = stubFetch(() =>
      sseResponse([{ choices: [{ delta: { content: "cut" }, finish_reason: "length" }] }]),
    );
    const p = new OpenAICompatibleProvider({ id: "local", baseUrl: "http://m/v1", model: "q" });
    const events = await collect(
      p.stream({ system: "", messages: [{ role: "user", parts: [{ type: "text", text: "x" }] }] }),
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stop: "max_tokens" });
    expect(fetch.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Authorization");
    expect(bodyOf(fetch)).not.toHaveProperty("tools");
    expect(bodyOf(fetch).messages).toEqual([{ role: "user", content: "x" }]);
  });

  it("turns HTTP and network failures into provider errors", async () => {
    stubFetch(
      () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }),
    );
    const p = new OpenAICompatibleProvider({ apiKey: "k", model: "m" });
    const run = () => collect(p.stream({ system: "", messages: [{ role: "user", parts: [] }] }));
    await expect(run()).rejects.toThrow("openai rejected the API key.");

    stubFetch(
      () => new Response(JSON.stringify({ error: { message: "no such model" } }), { status: 404 }),
    );
    await expect(run()).rejects.toThrow("openai API error 404: no such model");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const local = new OpenAICompatibleProvider({ id: "local", baseUrl: "http://m/v1", model: "q" });
    await expect(
      collect(local.stream({ system: "", messages: [{ role: "user", parts: [] }] })),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("OpenAICompatibleProvider.json", () => {
  afterEach(() => vi.unstubAllGlobals());

  const Answer = z.object({ title: z.string(), tags: z.array(z.string()).default([]) });
  const completion = (content: string) =>
    new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      }),
    );

  it("asks for a json_schema response and checks it with zod", async () => {
    const fetch = stubFetch(() => completion('{"title":"x"}'));
    const p = new OpenAICompatibleProvider({ apiKey: "k", model: "m" });
    const out = await p.json({ system: "sys", prompt: "go" }, Answer);
    expect(out).toEqual({
      data: { title: "x", tags: [] },
      usage: { input_tokens: 9, output_tokens: 4 },
    });
    const body = bodyOf(fetch);
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
    ]);
    expect(body.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "output", schema: { type: "object" } },
    });
    expect(body).not.toHaveProperty("stream");
  });

  it("rejects output that does not match the schema", async () => {
    stubFetch(() => completion('{"tags":[1]}'));
    const p = new OpenAICompatibleProvider({ apiKey: "k", model: "m" });
    await expect(p.json({ system: "", prompt: "go" }, Answer)).rejects.toThrow(
      "does not match the schema",
    );
  });
});

describe("Providers registry", () => {
  const dataDir = () => mkdtempSync(join(tmpdir(), "fio-providers-"));

  it("registers openai from the key file and local from its URL and model", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "openai.key"), "sk-file\n");
    const providers = new Providers({
      dataDir: dir,
      env: { FIO_LOCAL_URL: "http://localhost:11434/v1", FIO_LOCAL_MODEL: "qwen3" },
    });
    expect(providers.info).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "openai", model: "gpt-5", configured: true }),
        expect.objectContaining({ id: "local", model: "qwen3", configured: true }),
      ]),
    );
    expect(providers.capo({ FIO_CAPO_PROVIDER: "local" })).toMatchObject({
      id: "local",
      model: "qwen3",
    });
    expect(providers.capo({ FIO_CAPO_PROVIDER: "openai" }).id).toBe("openai");
    const other = providers.withModel("openai", "gpt-other");
    expect(other.capabilities).toEqual({ tools: true, json: true });
    expect(other).toMatchObject({ id: "openai", model: "gpt-other" });
  });

  it("leaves both unconfigured without a key or a local URL", () => {
    const providers = new Providers({ dataDir: dataDir(), env: { FIO_LOCAL_MODEL: "qwen3" } });
    expect(providers.get("openai")).toBeUndefined();
    expect(providers.get("local")).toBeUndefined();
    expect(() => providers.capo({ FIO_CAPO_PROVIDER: "openai" })).toThrow("is not configured");
    expect(providers.capo({}).id).toBe("claude-code");
  });
});
