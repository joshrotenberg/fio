import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { build, sse } from "./app-harness.ts";
import { call, done, FakeProvider, text } from "./fakes.ts";

describe("research in the app", () => {
  it("writes research documents from write_note and serves them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-research-app-"));
    const provider = new FakeProvider([
      [
        call("r1", "write_note", {
          kind: "research",
          title: "OTP on Sprites",
          name: "otp-sprites",
          text: "## Answer\n\nYes. See josh/fio#72.",
        }),
        done("tool_calls"),
      ],
      [text("Written."), done()],
      [
        call("r2", "write_note", {
          kind: "research",
          title: "OTP on Sprites at five nodes",
          name: "otp-sprites",
          text: "## Answer\n\nFive times the cost.",
        }),
        done("tool_calls"),
      ],
      [text("Revised."), done()],
    ]);
    const { app, store, records } = build({ provider, outputsDir: join(dir, "outputs") });
    const post = (t: string) => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t }),
    });
    try {
      await sse(await app.request("/api/chat", post("look into OTP on Sprites")));
      await sse(await app.request("/api/chat", post("what about five nodes?")));
      expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(
        expect.arrayContaining([
          "get_research",
          "list_research",
          "set_research_status",
          "link_research",
          "search_by_tags",
          "list_tags",
          "health",
        ]),
      );
      expect(records.list({ kind: "research" })).toHaveLength(1);
      const tagged = await (await app.request("/api/tags?tags=kind:research")).json();
      expect(tagged.items).toHaveLength(1);
      expect(tagged.items[0]).toMatchObject({
        key: `record:${records.list({ kind: "research" })[0]?.id}`,
        text: "## Answer\n\nFive times the cost.",
      });
      const list = await (await app.request("/api/research?status=answered")).json();
      expect(list.research).toHaveLength(1);
      expect(list.research[0]).toMatchObject({
        name: "otp-sprites",
        question: "OTP on Sprites",
        status: "answered",
        links: ["josh/fio#72"],
        revisions: 2,
      });
      expect((await (await app.request("/api/research?status=open")).json()).research).toEqual([]);
      expect((await (await app.request("/api/research?q=five")).json()).research).toHaveLength(1);
      const one = await (await app.request("/api/research/otp-sprites")).json();
      expect(one.revisions.map((v: { n: number; prompt: string }) => [v.n, v.prompt])).toEqual([
        [1, "OTP on Sprites"],
        [2, "OTP on Sprites at five nodes"],
      ]);
      expect((await app.request("/api/research/missing")).status).toBe(404);
      const outputs = (await (await app.request("/api/outputs")).json()).outputs.map(
        (f: { path: string }) => f.path,
      );
      expect(outputs.sort()).toEqual([
        "research/otp-sprites.md",
        "research/otp-sprites/1.md",
        "research/otp-sprites/2.md",
      ]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
