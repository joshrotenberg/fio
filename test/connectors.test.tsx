import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectorsPanel, OutputsPanel } from "../src/client/components/Panels.tsx";
import { GitHubApi } from "../src/server/github.ts";
import { Providers } from "../src/server/providers/index.ts";
import { observedProvider } from "../src/server/providers/observed.ts";
import type { ProviderInfo } from "../src/shared/schema.ts";
import { Status } from "../src/shared/schema.ts";
import { done, FakeProvider, text } from "./fakes.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("connector observations", () => {
  it("records real stream failures and clears the error after a successful call", async () => {
    const fake = new FakeProvider([]);
    const info: ProviderInfo = { id: fake.id, model: fake.model, configured: true };
    const provider = observedProvider(fake, info);
    const request = { system: "test", messages: [] };
    const consume = async () => {
      const events = [];
      for await (const event of provider.stream(request)) events.push(event);
      return events;
    };
    expect(info.last_call_at).toBeUndefined();
    await expect(consume()).rejects.toThrow("no scripted turn left");
    expect(info.last_error).toBe("no scripted turn left");
    expect(info.last_latency_ms).toBeGreaterThanOrEqual(0);
    expect(info.last_call_at).toBeGreaterThan(0);
    vi.spyOn(fake, "stream").mockImplementation(async function* () {
      yield text("ok");
      yield done();
    });
    expect(await consume()).toEqual([text("ok"), done()]);
    expect(info.last_error).toBeNull();
    expect(fake.requests[0]).toBe(request);
  });

  it("observes structured requests without changing results or errors", async () => {
    const fake = new FakeProvider([]);
    const info: ProviderInfo = { id: fake.id, model: fake.model, configured: true };
    const provider = observedProvider(fake, info);
    const schema = z.string();
    const request = { system: "test", prompt: "test" };
    await expect(provider.json(request, schema)).rejects.toThrow("not scripted");
    expect(info.last_error).toBe("not scripted");
    const result = { data: "answer", usage: { input_tokens: 1, output_tokens: 2 } };
    const json = vi.spyOn(fake, "json").mockResolvedValue(result);
    expect(await provider.json(request, schema)).toBe(result);
    expect(json).toHaveBeenCalledWith(request, schema);
    expect(info.last_error).toBeNull();
  });

  it("tracks registry providers, including model overrides", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ error: { message: "unavailable" } }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const providers = new Providers({ dataDir: "/nonexistent", env: { OPENAI_API_KEY: "test" } });
    const info = providers.info.find((p) => p.id === "openai");
    expect(info).toMatchObject({ last_error: null, last_latency_ms: null, last_call_at: null });
    const provider = providers.withModel("openai", "other-model");
    await expect(provider.json({ system: "test", prompt: "test" }, z.string())).rejects.toThrow();
    expect(info?.last_error).toContain("503");
    expect(info?.last_latency_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body).model).toBe("other-model");
  });

  it("reads reported GitHub scopes without returning credentials", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ login: "josh" }, { headers: { "x-oauth-scopes": "repo, read:org" } }),
      );
    vi.stubGlobal("fetch", fetch);
    const github = new GitHubApi("secret");
    expect(await github.identity()).toEqual({ login: "josh", scopes: ["repo", "read:org"] });
    fetch.mockResolvedValueOnce(Response.json({ login: "josh" }));
    expect(await github.identity()).toEqual({ login: "josh", scopes: null });
    fetch.mockResolvedValueOnce(new Response("", { status: 401 }));
    await expect(github.identity()).rejects.toThrow("GitHub 401 for /user");
    expect(await new GitHubApi("").identity()).toEqual({ login: null, scopes: null });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("connector and output facts", () => {
  it("renders measured, unconfigured, and unknown connector states", () => {
    const status = Status.parse({
      capo: { provider: "fake", model: "test", tools: true },
      providers: [
        {
          id: "fake",
          model: "test",
          configured: true,
          last_latency_ms: 0,
          last_call_at: Date.now(),
          last_error: "Endpoint unreachable",
        },
        { id: "local", model: "", configured: false },
      ],
      repos: [],
      messages: 0,
      context_tokens: 0,
      context_budget: 60_000,
      github: { configured: true, login: "josh", scopes: ["repo"] },
    });
    const html = renderToStaticMarkup(<ConnectorsPanel status={status} />);
    for (const fact of [
      "Login: josh",
      "Scopes: repo",
      "0 ms",
      "Endpoint unreachable",
      "Not configured",
      "none observed",
      "not measured",
    ])
      expect(html).toContain(fact);
    expect(
      renderToStaticMarkup(
        <ConnectorsPanel status={{ ...status, github: { configured: false, login: null } }} />,
      ),
    ).toContain("not reported");
  });

  it("renders output metadata and downloads, empty state, and errors", () => {
    const view = {
      outputs: [
        {
          path: "notes/a.md",
          bytes: 42,
          updated_at: Date.now(),
          download_url: "/api/outputs/download?path=notes%2Fa.md",
        },
      ],
      error: null,
    };
    const html = renderToStaticMarkup(<OutputsPanel view={view} />);
    expect(html).toContain('href="/api/outputs/download?path=notes%2Fa.md"');
    expect(html).toContain("42 bytes");
    expect(renderToStaticMarkup(<OutputsPanel view={{ outputs: [], error: null }} />)).toContain(
      "No outputs yet",
    );
    expect(
      renderToStaticMarkup(<OutputsPanel view={{ outputs: [], error: "Cannot read outputs" }} />),
    ).toContain("Cannot read outputs");
  });
});
