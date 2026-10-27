import { EFFORTS, type Effort, type Profile, TIERS, type Tier } from "../shared/jobs.ts";

/**
 * Model and effort by the kind of work, as a table rather than per-job judgment, so spend is
 * predictable and a wrong choice is easy to find. Recorded on the job, shown in the panel,
 * overridable from a job's input, and escalated one step for a retry after a failure.
 */
export const PROFILES: Record<string, Profile> = {
  implement_issue: { tier: "strong", effort: "high" },
  check_release: { tier: "cheap", effort: "low" },
  review_pr: { tier: "strong", effort: "high" },
  address_review: { tier: "mid", effort: "medium" },
  fix_checks: { tier: "mid", effort: "medium" },
  resolve_conflicts: { tier: "mid", effort: "medium" },
  ready_pr: { tier: "cheap", effort: "low" },
  merge_pr: { tier: "cheap", effort: "low" },
  subagent: { tier: "mid", effort: "medium" },
  tag_topics: { tier: "cheap", effort: "low" },
  repo_profile: { tier: "cheap", effort: "low" },
  self_review: { tier: "mid", effort: "medium" },
  research: { tier: "mid", effort: "medium" },
  default: { tier: "mid", effort: "medium" },
};

export function profileFor(action: string, failedAttempts = 0): Profile {
  let p = PROFILES[action] ?? PROFILES.default ?? { tier: "mid", effort: "medium" };
  for (let i = 0; i < failedAttempts; i++) p = escalate(p);
  return p;
}

/** One step up in tier and effort; the top stays the top. */
export function escalate(p: Profile): Profile {
  const up = <T extends string>(list: readonly T[], v: T): T =>
    list[Math.min(list.indexOf(v) + 1, list.length - 1)] as T;
  return { ...p, tier: up(TIERS, p.tier), effort: up(EFFORTS, p.effort) };
}

/** Tiers to model names per harness. A tier survives a model rename; the map changes once. */
export const MODELS: Record<string, Record<Tier, string>> = {
  "claude-code": { strong: "opus", mid: "sonnet", cheap: "haiku" },
  anthropic: { strong: "claude-opus-5-5", mid: "claude-sonnet-5-5", cheap: "claude-haiku-5-5" },
  // Codex: the configured default model at every tier; effort carries the difference. FIO_CODEX_MODELS
  // ("strong=...,mid=...,cheap=...") names models per tier when wanted.
  codex: parseTierMap(process.env.FIO_CODEX_MODELS ?? ""),
};

export function parseTierMap(spec: string): Record<Tier, string> {
  const out: Record<Tier, string> = { strong: "", mid: "", cheap: "" };
  for (const part of spec.split(",")) {
    const [k, v] = part.split("=").map((x) => x.trim());
    if (k && v && (TIERS as readonly string[]).includes(k)) out[k as Tier] = v;
  }
  return out;
}

/** The model a profile means on a harness: the explicit one, else the tier's, else none. */
export function modelFor(harness: string, p: Profile | undefined): string | undefined {
  if (!p) return undefined;
  if (p.model) return p.model;
  return MODELS[harness]?.[p.tier] || undefined;
}

export function effortOf(p: Profile | undefined): Effort | undefined {
  return p?.effort;
}

/** A profile from a job's input, if any; invalid input is ignored rather than failing the job. */
export function profileOf(input: Record<string, unknown>): Profile | undefined {
  const raw = input.profile;
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const tier = (TIERS as readonly string[]).includes(String(r.tier)) ? (r.tier as Tier) : undefined;
  const effort = (EFFORTS as readonly string[]).includes(String(r.effort))
    ? (r.effort as Effort)
    : undefined;
  if (!tier && !effort && typeof r.model !== "string") return undefined;
  return {
    tier: tier ?? "mid",
    effort: effort ?? "medium",
    ...(typeof r.model === "string" ? { model: r.model } : {}),
  };
}
