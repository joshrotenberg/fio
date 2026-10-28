import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { build, sse } from "./app-harness.ts";
import { call, done, FakeProvider, text } from "./fakes.ts";

describe("app", () => {
  it("lists write_note files and downloads bytes behind authentication", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-outputs-"));
    const provider = new FakeProvider([
      [
        call("note", "write_note", { title: "Design notes", text: "A saved decision." }),
        done("tool_calls"),
      ],
      [text("Saved."), done()],
    ]);
    const { app, store } = build({ token: "secret", provider, outputsDir: join(dir, "outputs") });
    try {
      const auth = { Authorization: "Bearer secret" };
      expect((await app.request("/api/outputs")).status).toBe(401);
      expect((await app.request("/api/outputs/download?path=notes/test.md")).status).toBe(401);
      expect(await (await app.request("/api/outputs", { headers: auth })).json()).toEqual({
        outputs: [],
        error: null,
      });
      await sse(
        await app.request("/api/chat", {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Keep these notes" }),
        }),
      );
      mkdirSync(join(dir, "outputs", "drafts"));
      writeFileSync(join(dir, "outputs", "drafts", "résumé #1.txt"), "Draft text");
      writeFileSync(join(dir, "secret"), "private");
      symlinkSync(join(dir, "secret"), join(dir, "outputs", "secret-link"));
      symlinkSync(dir, join(dir, "outputs", "dir-link"));
      const listing = await (await app.request("/api/outputs", { headers: auth })).json();
      expect(listing.error).toBeNull();
      expect(listing.outputs).toHaveLength(2);
      const note = listing.outputs.find((f: { path: string }) => f.path.startsWith("notes/"));
      const file = await app.request(note.download_url, { headers: auth });
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("application/octet-stream");
      expect(file.headers.get("content-disposition")).toContain("attachment;");
      expect(file.headers.get("cache-control")).toBe("no-store");
      expect(await file.text()).toContain("A saved decision.");
      const draft = listing.outputs.find((f: { path: string }) => f.path.startsWith("drafts/"));
      const download = await app.request(draft.download_url, { headers: auth });
      expect(download.headers.get("content-disposition")).toContain("r%C3%A9sum%C3%A9%20%231.txt");
      expect(await download.text()).toBe("Draft text");
      for (const path of [
        "../secret",
        "/secret",
        "drafts/../../secret",
        "secret-link",
        "dir-link/secret",
        "notes",
        "missing",
        "notes\\secret",
        "a\u0000b",
      ]) {
        expect(
          (
            await app.request(`/api/outputs/download?path=${encodeURIComponent(path)}`, {
              headers: auth,
            })
          ).status,
        ).toBe(404);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caches connector identity, reports failures, and retries on refresh", async () => {
    const { app, github } = build();
    const identity = vi.fn().mockResolvedValue({ login: "josh", scopes: ["repo", "read:org"] });
    Object.assign(github, { identity });
    const read = async (refresh = false) =>
      (await app.request(`/api/status${refresh ? "?refresh=1" : ""}`)).json();
    expect((await read()).github).toEqual({
      configured: true,
      login: "josh",
      scopes: ["repo", "read:org"],
      error: null,
    });
    await read();
    expect(identity).toHaveBeenCalledTimes(1);
    identity.mockRejectedValueOnce(new Error("GitHub 401 for /user"));
    expect((await read(true)).github).toMatchObject({
      login: "josh",
      error: "GitHub 401 for /user",
    });
    identity.mockResolvedValueOnce({ login: "new-login", scopes: null });
    expect((await read(true)).github).toMatchObject({
      login: "new-login",
      scopes: null,
      error: null,
    });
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
});
