import type { JobStore } from "./jobs.ts";
import type { SelfContext } from "./prompts.ts";
import type { Watch } from "./watch.ts";

export const SELF_REVIEW_SYSTEM =
  "You are reviewing fio, a development agent, from the inside. Be concrete and short. Report in the required JSON shape: done (what you looked at), next, blockers, decisions, snippet, and attention: up to three items of kind approval, each text starting with 'File issue: <conventional-commit title>' followed by a two or three sentence body with the labels to use (p1/p2/p3, area/*, size/*). Fixes and improvements alike. No em dashes.";

/** The prompt for a self-review job: what fio is, what failed, what is waiting, what is open. */
export function selfReviewPrompt(
  self: SelfContext,
  openIssues: { number: number; title: string; labels: string[] }[],
): string {
  const issues = openIssues
    .slice(0, 40)
    .map((i) => `- #${i.number} ${i.title}${i.labels.length ? ` [${i.labels.join(", ")}]` : ""}`);
  return [
    self.architecture.trim(),
    "",
    `Job kinds: ${self.kinds.join(", ")}. Harnesses seen: ${self.harnesses.join(", ") || "none"}.`,
    "",
    "Recent failed jobs:",
    ...(self.failed.length
      ? self.failed.map((f) => `- ${f.when} ${f.kind} on ${f.project}: ${f.error}`)
      : ["- none"]),
    "",
    "Proposals waiting for the person:",
    ...(self.proposals.length
      ? self.proposals.map((p) => `- ${p.action} ${p.repo}#${p.number}: ${p.reason}`)
      : ["- none"]),
    "",
    "Open issues on joshrotenberg/fio:",
    ...(issues.length ? issues : ["- none"]),
    "",
    "Task: find up to three things worth filing as issues on joshrotenberg/fio that are not already open: failures that repeat, rules that misfire, missing pieces the architecture implies, and improvements a person using fio daily would want next. Prefer small, bounded issues. Put each as an attention item of kind approval whose text starts with 'File issue:'.",
  ].join("\n");
}

/** One readable line of an error, even when it is a JSON blob. */
export function firstLine(error: string): string {
  const t = error.trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      const parsed = JSON.parse(t) as unknown;
      const issues = Array.isArray(parsed) ? parsed : [parsed];
      const msgs = issues
        .map((i) =>
          i && typeof i === "object" && "message" in i
            ? String((i as { message: unknown }).message)
            : "",
        )
        .filter(Boolean);
      if (msgs.length) return msgs.join("; ").slice(0, 200);
    } catch {}
  }
  return t.replace(/\s+/g, " ").slice(0, 200);
}

/** Gather what the capo and the self review both read. */
export function gatherSelf(o: {
  architecture: string;
  kinds: string[];
  jobs: JobStore;
  watch: Watch;
}): SelfContext {
  return {
    architecture: o.architecture,
    kinds: o.kinds,
    harnesses: o.jobs.availableHarnesses(),
    failed: o.jobs.list({ status: "failed", limit: 8 }).map((j) => ({
      id: j.id,
      kind: j.kind,
      project: j.project,
      error: firstLine(j.error ?? ""),
      when: new Date(j.finished_at ?? j.created_at).toISOString().slice(0, 16),
    })),
    proposals: o.watch.proposals().map((w) => ({
      id: w.id,
      action: w.action,
      repo: w.repo,
      number: w.number,
      reason: w.context?.waiting ?? w.reason,
      title: w.title,
      context: w.context,
    })),
  };
}
