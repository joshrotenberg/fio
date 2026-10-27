import { describe, expect, it } from "vitest";
import { z } from "zod";
import { answerOptions, sentenceCase } from "../src/client/lib/answers.ts";
import { AttentionItem, JobReport } from "../src/shared/jobs.ts";

describe("answer options", () => {
  it("puts the recommended option first, matched ignoring case", () => {
    const options = answerOptions({
      kind: "choice",
      options: ["open issues", "approve as is", "Go"],
      recommended: "Approve as is ",
    });
    expect(options.map((o) => [o.value, o.label, o.recommended])).toEqual([
      ["approve as is", "Approve as is", true],
      ["open issues", "Open issues", false],
      ["Go", "Go", false],
    ]);
  });

  it("ignores a recommendation that matches no option", () => {
    const options = answerOptions({ kind: "choice", options: ["A", "B"], recommended: "C" });
    expect(options.map((o) => [o.value, o.recommended])).toEqual([
      ["A", false],
      ["B", false],
    ]);
  });

  it("offers yes and no for an approval without options, and can recommend one", () => {
    const options = answerOptions({ kind: "approval", options: [], recommended: "no" });
    expect(options.map((o) => [o.value, o.label, o.recommended])).toEqual([
      ["no", "No", true],
      ["yes", "Yes", false],
    ]);
  });

  it("marks options longer than 24 characters as long", () => {
    const options = answerOptions({
      kind: "choice",
      options: ["merge it", "open follow-up issues for each gap"],
      recommended: null,
    });
    expect(options.map((o) => o.long)).toEqual([false, true]);
  });

  it("capitalizes the first letter only", () => {
    expect(sentenceCase("open PRs on fio")).toBe("Open PRs on fio");
  });
});

describe("recommended in the schemas", () => {
  it("defaults to null, so stored items without it still parse", () => {
    expect(AttentionItem.parse({ id: "a", kind: "approval", text: "ok?" }).recommended).toBeNull();
  });

  it("is required in the report schema workers fill, as strict structured output needs", () => {
    const schema = z.toJSONSchema(JobReport, { target: "draft-7" });
    expect(schema).toMatchObject({
      properties: { attention: { items: { required: expect.arrayContaining(["recommended"]) } } },
    });
  });

  it("lists every property as required, at every object level", () => {
    const missing: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) {
        for (const [i, n] of node.entries()) walk(n, `${path}[${i}]`);
      } else if (node && typeof node === "object") {
        const o = node as Record<string, unknown>;
        if (o.properties && typeof o.properties === "object") {
          const required = (o.required as string[] | undefined) ?? [];
          for (const key of Object.keys(o.properties)) {
            if (!required.includes(key)) missing.push(`${path}.${key}`);
          }
        }
        for (const [k, v] of Object.entries(o)) walk(v, `${path}.${k}`);
      }
    };
    walk(z.toJSONSchema(JobReport, { target: "draft-7" }), "$");
    expect(missing).toEqual([]);
  });
});
