import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { RecordStore } from "../src/server/records.ts";
import { ResearchStore, researchLinks } from "../src/server/research.ts";
import { researchTools } from "../src/server/tools.ts";
import { researchSlug } from "../src/shared/research.ts";

const root = mkdtempSync(join(tmpdir(), "fio-research-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const fresh = () => {
  const db = new DatabaseSync(":memory:");
  const dir = join(root, String(dirs++));
  const records = new RecordStore(db, { notesDir: join(dir, "notes") });
  return {
    db,
    dir,
    records,
    research: new ResearchStore(db, records, { dir: join(dir, "research") }),
  };
};

describe("research names and links", () => {
  it("slugs questions and finds issue and PR references", () => {
    expect(researchSlug("Can a Sprite wake on OTP?")).toBe("can-a-sprite-wake-on-otp");
    expect(researchSlug("???")).toBe("research");
    expect(researchSlug("x".repeat(80))).toHaveLength(60);
    expect(
      researchLinks(
        "See joshrotenberg/fio#72, https://github.com/Josh/Parole/pull/9 and https://github.com/josh/fio/issues/3. Not docs/a/b#4 or #5.",
      ),
    ).toEqual(["josh/parole#9", "josh/fio#3", "joshrotenberg/fio#72"]);
  });
});

describe("ResearchStore", () => {
  it("keeps one record per question and every revision in the table and the mirror", () => {
    const { dir, records, research } = fresh();
    const open = research.create({ question: "Can a Sprite wake on OTP?", project: "josh/fio" }, 1);
    expect(open).toMatchObject({ name: "can-a-sprite-wake-on-otp", status: "open", revisions: 0 });
    expect(readFileSync(join(dir, "research", `${open.name}.md`), "utf8")).toContain(
      "No revision yet.",
    );
    expect(() => research.create({ name: open.name, question: "again" })).toThrow(/exists/);
    expect(() => research.create({ name: "Bad Name", question: "x" })).toThrow();

    const first = research.write(
      {
        name: open.name,
        question: "ignored",
        text: "## Answer\n\nYes, through joshrotenberg/fio#72.",
      },
      2,
    );
    expect(first.revision).toBe(1);
    expect(first.document).toMatchObject({
      status: "answered",
      revisions: 1,
      links: ["joshrotenberg/fio#72"],
      question: "Can a Sprite wake on OTP?",
    });
    const second = research.write(
      {
        name: open.name,
        question: "ignored",
        prompt: "what would it cost at five nodes?",
        text: "## Answer\n\nAbout five times as much.",
        job_id: "job-abcdef123",
        tags: ["sprites"],
      },
      3,
    );
    expect(second.revision).toBe(2);
    expect(second.document.record_id).toBe(first.document.record_id);

    // The index holds only the current text, under the question.
    expect(records.list({ kind: "research" })).toHaveLength(1);
    const record = records.get(second.document.record_id);
    expect(record).toMatchObject({ title: "Can a Sprite wake on OTP?", tags: ["sprites"] });
    expect(record?.text).toContain("five times");
    expect(records.search("five times").map((h) => h.id)).toEqual([record?.id]);
    expect(records.search("joshrotenberg")).toEqual([]);
    // Research is mirrored under research/, not notes/.
    expect(existsSync(join(dir, "notes"))).toBe(true);
    expect(existsSync(records.filePath(record as NonNullable<typeof record>))).toBe(false);

    expect(research.revisions(open.name).map((v) => [v.n, v.prompt, v.job_id])).toEqual([
      [1, "Can a Sprite wake on OTP?", ""],
      [2, "what would it cost at five nodes?", "job-abcdef123"],
    ]);
    const head = readFileSync(research.filePath(open.name), "utf8");
    expect(head).toContain("# Can a Sprite wake on OTP?");
    expect(head).toContain("status: answered  project: josh/fio");
    expect(head).toContain("links: joshrotenberg/fio#72");
    expect(head).toContain(
      "- 2, 1970-01-01T00:00:00.003Z, job job-abcd: what would it cost at five nodes?",
    );
    expect(head).toContain("About five times as much.");
    expect(head).not.toContain("through joshrotenberg");
    expect(readFileSync(research.filePath(open.name, 1), "utf8")).toContain("Yes, through");
    expect(readFileSync(research.filePath(open.name, 2), "utf8")).toContain("job: job-abcdef123");
  });

  it("creates a document from a write with a new name, and revises it with the same title", () => {
    const { research } = fresh();
    const a = research.write({
      question: "Tailscale serve for the PWA",
      text: "HTTPS on the tailnet.",
    });
    expect(a.document.name).toBe("tailscale-serve-for-the-pwa");
    const b = research.write({ question: "Tailscale serve for the PWA", text: "Also Funnel." });
    expect(b).toMatchObject({ revision: 2, document: { name: a.document.name, revisions: 2 } });
  });

  it("moves between statuses with the rules from the design", () => {
    const { research } = fresh();
    const old = research.write({ name: "old", question: "Old question", text: "old answer" }, 1);
    research.write({ name: "new", question: "New question", text: "new answer" }, 2);
    research.create({ name: "empty", question: "Unanswered" }, 3);

    expect(() => research.setStatus("empty", "answered")).toThrow(/no revision/);
    expect(() => research.setStatus("old", "superseded")).toThrow(/superseded_by/);
    expect(() => research.setStatus("old", "superseded", "old")).toThrow(/itself/);
    expect(() => research.setStatus("old", "superseded", "missing")).toThrow(/no research/);
    expect(() => research.setStatus("missing", "open")).toThrow(/no research/);
    expect(research.setStatus("old", "superseded", "new", 4)).toMatchObject({
      status: "superseded",
      superseded_by: "new",
    });
    expect(readFileSync(research.filePath("old"), "utf8")).toContain("superseded by: new");
    expect(research.setStatus("new", "open", "", 5).status).toBe("open");

    // Open first, then the most recently updated.
    expect(research.list().map((d) => d.name)).toEqual(["new", "empty", "old"]);
    expect(research.list({ status: "superseded" }).map((d) => d.name)).toEqual(["old"]);
    // A new revision answers it again and clears superseded_by.
    expect(
      research.write({ name: old.document.name, question: "", text: "revisited" }, 6).document,
    ).toMatchObject({ status: "answered", superseded_by: "" });
  });

  it("adds links and searches questions and current text", () => {
    const { research } = fresh();
    research.write({
      name: "otp",
      question: "OTP on Sprites",
      text: "Elixir releases boot in 2s.",
    });
    research.create({ name: "wake", question: "Sprite wake policy 100%" });
    expect(
      research.link("otp", ["josh/fio#1", "https://github.com/josh/fio/pull/2", "josh/fio#1"])
        .links,
    ).toEqual(["josh/fio#1", "josh/fio#2"]);
    expect(() => research.link("otp", ["not a ref"])).toThrow(/not an issue or PR/);
    expect(research.list({ q: "elixir" }).map((d) => d.name)).toEqual(["otp"]);
    expect(research.list({ q: "wake policy" }).map((d) => d.name)).toEqual(["wake"]);
    expect(research.list({ q: "100%" }).map((d) => d.name)).toEqual(["wake"]);
    expect(research.list({ q: "nothing here" })).toEqual([]);
  });

  it("migrates existing research records once, with one revision each", () => {
    const db = new DatabaseSync(":memory:");
    const dir = join(root, "migrate");
    const records = new RecordStore(db);
    const a = records.add(
      {
        kind: "research",
        title: "Tailscale serve",
        text: "See josh/fio#4.",
        project: "josh/fio",
        source: "job:j1",
      },
      10,
    );
    const b = records.add(
      { kind: "research", title: "Tailscale serve", text: "A second one." },
      20,
    );
    records.add({ kind: "note", title: "Not research", text: "a note" }, 30);
    const research = new ResearchStore(db, records, { dir });
    expect(research.list().map((d) => [d.name, d.record_id, d.status, d.revisions])).toEqual([
      ["tailscale-serve-2", b.id, "answered", 1],
      ["tailscale-serve", a.id, "answered", 1],
    ]);
    expect(research.get("tailscale-serve")).toMatchObject({
      project: "josh/fio",
      links: ["josh/fio#4"],
      created_at: 10,
    });
    expect(research.current("tailscale-serve")).toMatchObject({
      n: 1,
      job_id: "j1",
      text: "See josh/fio#4.",
    });
    expect(readFileSync(research.filePath("tailscale-serve", 1), "utf8")).toContain(
      "See josh/fio#4.",
    );
    // A second start finds nothing new to migrate.
    expect(new ResearchStore(db, records).list()).toHaveLength(2);
  });

  it("serves documents through the capo's tools", async () => {
    const { research } = fresh();
    research.write({ name: "otp", question: "OTP on Sprites", text: "first" });
    research.write({ name: "otp", question: "", prompt: "again", text: "second" });
    const tools = Object.fromEntries(researchTools(research).map((t) => [t.spec.name, t]));
    const run = async (name: string, input: unknown) =>
      JSON.parse(await (tools[name]?.run(input) ?? ""));
    expect(await run("get_research", { name: "otp" })).toMatchObject({
      revision: 2,
      text: "second",
      history: [{ n: 1 }, { n: 2, prompt: "again" }],
    });
    expect((await run("get_research", { name: "otp", revision: 1 })).text).toBe("first");
    await expect(run("get_research", { name: "otp", revision: 3 })).rejects.toThrow(
      /no revision 3/,
    );
    expect(
      (await run("list_research", { status: "answered" })).map((d: { name: string }) => d.name),
    ).toEqual(["otp"]);
    expect((await run("set_research_status", { name: "otp", status: "open" })).status).toBe("open");
    expect((await run("link_research", { name: "otp", links: ["josh/fio#9"] })).links).toEqual([
      "josh/fio#9",
    ]);
  });
});
