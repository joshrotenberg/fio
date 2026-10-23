import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { call, done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

function build(o: { token?: string; provider?: FakeProvider; github?: FakeGitHub } = {}) {
  const store = new Store(":memory:");
  const github = o.github ?? new FakeGitHub([repo("fio"), repo("parole")]);
  const capo = o.provider ?? new FakeProvider([[text("hello"), done()]]);
  const app = createApp(store, {
    token: o.token ?? "",
    capo,
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, ["josh/fio", "josh/parole"]),
    repos: ["josh/fio", "josh/parole"],
  });
  return { app, store, github, capo };
}

async function sse(res: Response): Promise<{ event: string; data: unknown }[]> {
  const body = await res.text();
  return body
    .split("\n\n")
    .filter((c) => c.trim())
    .map((chunk) => ({
      event: /^event: (.*)$/m.exec(chunk)?.[1] ?? "",
      data: JSON.parse(/^data: (.*)$/m.exec(chunk)?.[1] || "null"),
    }));
}

describe("app", () => {
  it("requires the token when one is set, by query, cookie, or bearer", async () => {
    const { app } = build({ token: "secret" });
    expect((await app.request("/api/status")).status).toBe(401);
    expect((await app.request("/api/status?k=secret")).status).toBe(200);
    expect(
      (await app.request("/api/status", { headers: { Authorization: "Bearer secret" } })).status,
    ).toBe(200);
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "secret" }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("k=secret");
  });

  it("reports status and the repos dashboard, cached across calls", async () => {
    const { app, github } = build();
    const status = await (await app.request("/api/status")).json();
    expect(status).toMatchObject({
      capo: { provider: "fake", model: "fake-1", tools: true },
      repos: ["josh/fio", "josh/parole"],
      messages: 0,
      github: { configured: true, login: "josh" },
    });
    const d1 = await (await app.request("/api/repos")).json();
    expect(d1.repos.map((r: { name: string }) => r.name)).toEqual(["fio", "parole"]);
    await app.request("/api/repos");
    expect(github.calls.filter((c) => c.startsWith("dashboard"))).toHaveLength(1);
    await app.request("/api/repos?refresh=1");
    expect(github.calls.filter((c) => c.startsWith("dashboard"))).toHaveLength(2);
  });

  it("streams a turn and persists it", async () => {
    const provider = new FakeProvider([
      [call("c1", "repo_dashboard", {}), done("tool_calls")],
      [text("fio has 3 open issues"), done()],
    ]);
    const { app, store } = build({ provider });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "how is fio?" }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = await sse(res);
    expect(events.map((e) => e.event)).toEqual([
      "user",
      "tool_call",
      "assistant",
      "tool_result",
      "text",
      "assistant",
      "done",
    ]);
    expect(store.count()).toBe(4);
    const list = await (await app.request("/api/messages")).json();
    expect(list.messages).toHaveLength(4);
    // The system prompt carried the dashboard snapshot.
    expect(provider.requests[0]?.system).toContain("josh/fio: 3 open issues");
  });

  it("rejects an empty message", async () => {
    const { app } = build();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "  " }),
    });
    expect(res.status).toBe(400);
  });
});
