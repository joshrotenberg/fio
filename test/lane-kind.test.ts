import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BatchReport,
  claudeArgs,
  codexArgs,
  type Driver,
  type Harness,
  laneKind,
  rollReason,
  type Turn,
} from "../src/worker/kinds/lane.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const report = (number: number, action = "implement_issue") => ({
  number,
  action,
  done: `did ${number}`,
  next: "",
  blockers: "",
  decisions: "",
  snippet: "",
  document: "",
  attention: [],
});

function setup(o: { items?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "fio-lane-"));
  dirs.push(dataDir);
  const turns: (Turn & { harness: Harness })[] = [];
  let sessions = 0;
  const profiles: { text: string; source: string }[] = [];
  let fail = false;
  const driver =
    (harness: Harness): Driver =>
    async (t) => {
      turns.push({ ...t, harness });
      if (fail) throw new Error("boom");
      if (t.prompt.startsWith("This session is ending"))
        return {
          session: t.session ?? "",
          structured: { profile: `learned by ${harness}` },
          context_tokens: 0,
        };
      const numbers = [...t.prompt.matchAll(/^\d+\. (\w+) #(\d+)/gm)].map((m) => Number(m[2]));
      const structured: BatchReport = { plan: "in sequence", items: numbers.map((n) => report(n)) };
      return {
        session: t.session ?? `${harness}-s${++sessions}`,
        structured,
        context_tokens: 1000,
      };
    };
  let clock = 1_000_000;
  const kind = laneKind({
    drivers: { "claude-code": driver("claude-code"), codex: driver("codex") },
    git: async (_cwd, args) => (args[0] === "symbolic-ref" ? "origin/main\n" : ""),
    now: () => clock,
    limits: { tokens: 60_000, items: o.items ?? 8, idleMs: 7_200_000 },
    firstHarness: "claude-code",
  });
  const events: { type: string; text: string; data: Record<string, unknown> }[] = [];
  const ctx = (): KindContext => ({
    job: {} as KindContext["job"],
    signal: new AbortController().signal,
    emit: (e) => events.push(e as (typeof events)[number]),
    repoPath: () => "/work/lane",
    dataDir,
    rules: "RULES",
    env: {},
    capo: async (method, _path, body) => {
      if (method === "GET") {
        const last = profiles.at(-1);
        if (!last) throw new Error("HTTP 404");
        return last;
      }
      profiles.push(body as { text: string; source: string });
      return body;
    },
  });
  const batch = (...numbers: number[]) =>
    kind.run(
      {
        repo: "josh/snodo",
        items: numbers.map((n) => ({
          action: "implement_issue",
          number: n,
          prompt: `Implement #${n}.`,
        })),
      },
      ctx(),
    );
  return {
    turns,
    profiles,
    events,
    batch,
    tick: (ms: number) => {
      clock += ms;
    },
    failNext: (v: boolean) => {
      fail = v;
    },
  };
}

describe("lane kind", () => {
  it("starts a session with the rules, resumes it for the next batch, and joins the reports", async () => {
    const s = setup();
    const first = await s.batch(50, 51);
    expect(first.done).toContain("in sequence");
    expect(first.done).toContain("- implement_issue #50: did 50");
    expect(s.turns[0]).toMatchObject({ harness: "claude-code", session: null });
    expect(s.turns[0]?.system).toContain("RULES");
    await s.batch(52);
    expect(s.turns[1]).toMatchObject({ harness: "claude-code", session: "claude-code-s1" });
    expect(s.events.filter((e) => e.type === "lane").at(-1)?.data).toMatchObject({
      session: "claude-code-s1",
      items_in_session: 3,
    });
  });

  it("rolls after the item limit: the old session writes the profile, the new one starts from it on the other harness", async () => {
    const s = setup({ items: 2 });
    await s.batch(50, 51);
    await s.batch(52);
    // Roll: one profile turn on the old session, then a new codex session given the profile.
    expect(s.turns[1]).toMatchObject({ harness: "claude-code", session: "claude-code-s1" });
    expect(s.turns[1]?.prompt).toContain("This session is ending");
    expect(s.profiles).toEqual([
      {
        text: "learned by claude-code",
        source: "lane roll 1 (claude-code, 2 items, 2 items done)",
      },
    ]);
    expect(s.turns[2]).toMatchObject({ harness: "codex", session: null });
    expect(s.turns[2]?.prompt).toContain("learned by claude-code");
    expect(
      s.events.find((e) => e.type === "lane" && e.text.startsWith("rolled"))?.data,
    ).toMatchObject({
      roll: 1,
      from: "claude-code",
    });
  });

  it("rolls after a failed batch without writing a profile", async () => {
    const s = setup();
    await s.batch(50);
    s.failNext(true);
    await expect(s.batch(51)).rejects.toThrow("boom");
    s.failNext(false);
    await s.batch(52);
    expect(s.profiles).toEqual([]);
    expect(s.turns.at(-1)).toMatchObject({ harness: "codex", session: null });
  });

  it("rolls a session that sat idle", async () => {
    const s = setup();
    await s.batch(50);
    s.tick(3 * 3_600_000);
    await s.batch(51);
    expect(s.profiles).toHaveLength(1);
    expect(s.turns.at(-1)).toMatchObject({ harness: "codex", session: null });
  });
});

describe("roll reasons and resume flags", () => {
  const base = {
    harness: "claude-code" as const,
    session: "s",
    items: 1,
    context_tokens: 1000,
    started_at: 0,
    last_at: 0,
    failed: false,
    roll: 0,
  };
  const limits = { tokens: 60_000, items: 8, idleMs: 7_200_000 };
  it("names why a session rolls", () => {
    expect(rollReason({ ...base, session: null }, 0, limits)).toBeNull();
    expect(rollReason(base, 1000, limits)).toBeNull();
    expect(rollReason({ ...base, failed: true }, 0, limits)).toBe("the last batch failed");
    expect(rollReason({ ...base, context_tokens: 70_000 }, 0, limits)).toBe("context 70000 tokens");
    // Codex's token figure is work done, not context: its sessions ignore the budget.
    expect(
      rollReason({ ...base, harness: "codex", context_tokens: 593_548 }, 0, limits),
    ).toBeNull();
    expect(rollReason({ ...base, harness: "codex", items: 8 }, 0, limits)).toBe("8 items done");
    expect(rollReason({ ...base, items: 8 }, 0, limits)).toBe("8 items done");
    expect(rollReason(base, 7_200_000, limits)).toBe("idle 120 min");
  });

  it("resumes claude and codex sessions by id, and reads the prompt from stdin", () => {
    const c = claudeArgs({ session: "abc", system: "SYS", schemaJson: "{}" });
    expect(c.slice(-2)).toEqual(["--resume", "abc"]);
    expect(c).not.toContain("--no-session-persistence");
    expect(claudeArgs({ session: null, system: "SYS", schemaJson: "{}" }).slice(-2)).toEqual([
      "--append-system-prompt",
      "SYS",
    ]);
    const x = codexArgs({ session: "t1", cwd: "/w", schemaFile: "s", lastFile: "l" });
    expect(x.slice(0, 3)).toEqual(["exec", "resume", "t1"]);
    expect(x).not.toContain("--ephemeral");
    expect(x.at(-1)).toBe("-");
    expect(
      codexArgs({ session: null, cwd: "/w", schemaFile: "s", lastFile: "l" }).slice(-3),
    ).toEqual(["-C", "/w", "-"]);
  });
});
