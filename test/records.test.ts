import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { RecordStore, searchQuery } from "../src/server/records.ts";

const dir = mkdtempSync(join(tmpdir(), "fio-records-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("RecordStore", () => {
  it("turns a question into a safe query", () => {
    expect(searchQuery("What did we decide about the Sprite wake policy?")).toBe(
      '"decide" OR "sprite" OR "wake" OR "policy"',
    );
    expect(searchQuery("the a of")).toBe("");
    expect(searchQuery('fts "syntax" AND NOT (tricks)')).toBe('"fts" OR "syntax" OR "tricks"');
  });

  it("stores, searches with snippets and ranking, and writes notes as files", () => {
    const s = new RecordStore(new DatabaseSync(":memory:"), { notesDir: dir });
    const note = s.add({
      kind: "note",
      project: "josh/fio",
      title: "Sprite wake policy",
      text: "The capo wakes a sleeping Sprite with sprite exec when queued work has no live worker. Once per five minutes.",
      tags: ["sprites", "placement"],
    });
    s.add({
      kind: "research",
      title: "Tailscale serve",
      text: "Tailscale Serve gives HTTPS on the tailnet, which the PWA wants for its service worker.",
    });
    s.add({
      kind: "job_report",
      project: "josh/parole",
      title: "shell on josh/parole",
      text: "npm test exited 0",
      source: "job-1",
    });
    const file = s.filePath(note);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("# Sprite wake policy");
    expect(readFileSync(file, "utf8")).toContain("tags: sprites, placement");

    const hits = s.search("how does fio wake a sprite?");
    expect(hits.map((h) => h.title)).toEqual(["Sprite wake policy"]);
    expect(hits[0]?.snippet).toContain("[wake");
    expect(s.search("https for the pwa").map((h) => h.kind)).toEqual(["research"]);
    expect(s.search("test", { project: "josh/parole" })).toHaveLength(1);
    expect(s.search("test", { kind: "note" })).toHaveLength(0);
    expect(s.search("")).toEqual([]);

    s.update(note.id, {
      text: "Rewritten: wakes happen through the Sprites API token when the capo is itself on a Sprite.",
    });
    expect(s.search("api token").map((h) => h.id)).toEqual([note.id]);
    expect(readFileSync(file, "utf8")).toContain("Rewritten");
    expect(s.get(note.id.slice(0, 8))?.id).toBe(note.id);
    expect(s.latest("note")?.id).toBe(note.id);
    expect(s.has("job-1")).toBe(true);
    expect(s.list({ kind: "research" })).toHaveLength(1);
    expect(s.count()).toBe(3);
    expect(s.remove(note.id)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(s.search("sprite")).toEqual([]);
  });
});
