import { describe, expect, it } from "vitest";
import { chooseHarness, monthStart, otherHarness } from "../src/server/harness.ts";

describe("chooseHarness", () => {
  it("picks the least used this month, claude-code first on a tie", () => {
    expect(chooseHarness(["claude-code", "codex"], {})).toBe("claude-code");
    expect(chooseHarness(["claude-code", "codex"], { "claude-code": 1 })).toBe("codex");
    expect(chooseHarness(["claude-code", "codex"], { "claude-code": 3, codex: 3 })).toBe(
      "claude-code",
    );
    expect(chooseHarness(["codex"], { "claude-code": 0 })).toBe("codex");
    expect(chooseHarness([], {})).toBeUndefined();
    expect(chooseHarness(["claude-code", "codex"], { "claude-code": 0, codex: 5 }, "codex")).toBe(
      "codex",
    );
  });

  it("finds the other harness for a review, or the same one when alone", () => {
    expect(otherHarness("claude-code", ["claude-code", "codex"])).toBe("codex");
    expect(otherHarness("codex", ["claude-code"])).toBe("claude-code");
    expect(otherHarness("codex", ["codex"])).toBe("codex");
    expect(otherHarness("codex", [])).toBeUndefined();
  });

  it("monthStart is the first of the month in UTC", () => {
    expect(new Date(monthStart(Date.UTC(2026, 9, 23, 15))).toISOString()).toBe(
      "2026-10-01T00:00:00.000Z",
    );
  });
});
