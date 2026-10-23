import { describe, expect, it } from "vitest";
import { escalate, modelFor, parseTierMap, profileFor, profileOf } from "../src/server/profiles.ts";

describe("profiles", () => {
  it("has a profile per action and escalates one step per failed attempt", () => {
    expect(profileFor("implement_issue")).toEqual({ tier: "strong", effort: "high" });
    expect(profileFor("merge_pr")).toEqual({ tier: "cheap", effort: "low" });
    expect(profileFor("merge_pr", 1)).toEqual({ tier: "mid", effort: "medium" });
    expect(profileFor("merge_pr", 5)).toEqual({ tier: "strong", effort: "high" });
    expect(profileFor("unknown")).toEqual({ tier: "mid", effort: "medium" });
    expect(escalate({ tier: "strong", effort: "high", model: "x" })).toEqual({
      tier: "strong",
      effort: "high",
      model: "x",
    });
  });

  it("maps tiers to models per harness, with explicit models winning", () => {
    expect(modelFor("claude-code", { tier: "cheap", effort: "low" })).toBe("haiku");
    expect(modelFor("anthropic", { tier: "strong", effort: "high" })).toBe("claude-opus-5-5");
    expect(modelFor("codex", { tier: "mid", effort: "medium" })).toBeUndefined();
    expect(modelFor("codex", { tier: "mid", effort: "medium", model: "gpt-x" })).toBe("gpt-x");
    expect(modelFor("claude-code", undefined)).toBeUndefined();
    expect(parseTierMap("strong=a, mid=b,bogus=c")).toEqual({ strong: "a", mid: "b", cheap: "" });
  });

  it("reads a profile from a job's input, filling gaps and ignoring junk", () => {
    expect(profileOf({ profile: { tier: "cheap" } })).toEqual({ tier: "cheap", effort: "medium" });
    expect(profileOf({ profile: { model: "opus" } })).toEqual({
      tier: "mid",
      effort: "medium",
      model: "opus",
    });
    expect(profileOf({ profile: { tier: "huge" } })).toBeUndefined();
    expect(profileOf({})).toBeUndefined();
  });
});
