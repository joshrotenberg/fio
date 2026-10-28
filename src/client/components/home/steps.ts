import type { Job } from "../../../shared/jobs.ts";
import { firstLine } from "./ui.tsx";

export const DAY = 24 * 3600_000;

export const STEP_NOW: Record<string, string> = {
  check_pr: "checking",
  review_pr: "in review",
  address_review: "addressing review",
  fix_checks: "fixing checks",
  resolve_conflicts: "resolving conflicts",
  implement_issue: "building",
};

export const STEP_NEXT: Record<string, string> = {
  check_pr: "check next",
  review_pr: "review next",
  address_review: "changes requested",
  fix_checks: "checks failing",
  resolve_conflicts: "conflicts",
  ready_pr: "ready to mark",
  merge_pr: "ready to merge",
};

/** Which watch pass queued a job, as a suffix: ", by timer" or ", after job abc12345". */
export const passOf = (j: { input: Record<string, unknown> }) => {
  const pass = typeof j.input.pass === "string" ? j.input.pass : "";
  return !pass ? "" : pass.startsWith("after") ? `, ${pass}` : `, by ${pass}`;
};

export function jobLabel(j: Job): string {
  const items = j.input.items as { action: string; number: number }[] | undefined;
  if (j.kind === "lane" && items?.length)
    return `lane: ${items.map((i) => `${STEP_NOW[i.action] ?? i.action} #${i.number}`).join(", ")}`;
  const verb = STEP_NOW[String(j.input.action)];
  const n = j.input.number;
  if (verb && n) return `${verb} #${n}`;
  const text = String(j.input.prompt ?? j.input.command ?? "");
  return firstLine(text).slice(0, 60);
}
