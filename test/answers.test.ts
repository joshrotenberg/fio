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
});
