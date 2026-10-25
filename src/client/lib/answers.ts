import type { AttentionItem } from "../../shared/jobs.ts";

/** One button in an attention item's answer row. */
export type AnswerOption = {
  /** Recorded as the answer, exactly as the job wrote it. */
  value: string;
  /** Shown on the button: the value in sentence case. */
  label: string;
  /** The job recommends it: the primary button, placed first. */
  recommended: boolean;
  /** Too long to share a row on a phone. */
  long: boolean;
};

/** Options longer than this take the full width on a phone. */
export const LONG_OPTION = 24;

/**
 * The buttons for an attention item: its options, or yes and no for an approval without any,
 * with the recommended one first. A recommendation matches an option ignoring case and
 * surrounding space; one that matches none is ignored.
 */
export function answerOptions(
  item: Pick<AttentionItem, "kind" | "options" | "recommended">,
): AnswerOption[] {
  const values = item.options.length ? item.options : item.kind === "approval" ? ["yes", "no"] : [];
  const want = item.recommended?.trim().toLowerCase();
  const pick = want ? values.find((v) => v.trim().toLowerCase() === want) : undefined;
  const options = values.map((value) => ({
    value,
    label: sentenceCase(value),
    recommended: value === pick,
    long: value.trim().length > LONG_OPTION,
  }));
  return [...options.filter((o) => o.recommended), ...options.filter((o) => !o.recommended)];
}

/** The first letter capitalized, the rest left as written so names and acronyms survive. */
export function sentenceCase(s: string): string {
  const t = s.trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}
