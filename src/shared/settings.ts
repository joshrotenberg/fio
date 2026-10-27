import { z } from "zod";

/**
 * Per-repo rules: for each step of the watch loop, whether fio does it (act), proposes it in
 * Needs you (ask), or never proposes it (off), plus how it merges and which harness works.
 * A repo stores only what differs from the defaults, which depend on whether it is private.
 * The fixed rules in decide (contributor work, reach, self-rules, failed-before, releases)
 * ask whatever these say.
 */

export const Step = z.enum(["act", "ask", "off"]);
export type Step = z.infer<typeof Step>;

export const RepoSettings = z.object({
  /** scoped: act on p1 issues sized small or medium, ask on the rest. */
  implement: z.enum(["scoped", "act", "ask", "off"]),
  check: Step,
  review: Step,
  address: Step,
  fix: Step,
  conflicts: Step,
  ready: Step,
  /** auto: GitHub auto-merge when the repo allows it and has required checks, else act. */
  merge: z.enum(["auto", "act", "ask", "off"]),
  /** auto: the repo's allowed method, squash first. */
  merge_method: z.enum(["auto", "squash", "merge", "rebase"]),
  delete_branch: z.enum(["on", "off"]),
  harness: z.enum(["round-robin", "claude-code", "codex"]),
  /** A merge with more changed lines than this asks. */
  large_diff: z.number().int().min(1).max(1_000_000),
});
export type RepoSettings = z.infer<typeof RepoSettings>;
export type SettingKey = keyof RepoSettings;
export const SETTING_KEYS = Object.keys(RepoSettings.shape) as SettingKey[];

/** What a repo stores: only the keys that differ from its defaults. */
export const RepoOverrides = RepoSettings.partial();
export type RepoOverrides = z.infer<typeof RepoOverrides>;

export function defaultSettings(isPrivate: boolean): RepoSettings {
  const step: Step = isPrivate ? "act" : "ask";
  return {
    implement: isPrivate ? "scoped" : "ask",
    check: "act",
    review: "act",
    address: step,
    fix: step,
    conflicts: step,
    ready: "act",
    merge: isPrivate ? "auto" : "ask",
    merge_method: "auto",
    delete_branch: "on",
    harness: "round-robin",
    large_diff: 800,
  };
}

/** The defaults with the stored overrides on top; an override that no longer parses is ignored. */
export function resolveSettings(overrides: RepoOverrides, isPrivate: boolean): RepoSettings {
  const out = defaultSettings(isPrivate);
  for (const key of SETTING_KEYS) {
    const v = RepoSettings.shape[key].safeParse(overrides[key]);
    if (overrides[key] !== undefined && v.success) Object.assign(out, { [key]: v.data });
  }
  return out;
}

/** One row on the settings page: a label and its choices, or a number. */
export type SettingSpec = {
  key: SettingKey;
  label: string;
  choices?: { value: string; label: string }[];
};

const STEP_CHOICES = [
  { value: "act", label: "act" },
  { value: "ask", label: "ask" },
  { value: "off", label: "off" },
];

export const SETTING_SPECS: SettingSpec[] = [
  {
    key: "implement",
    label: "Implement issues",
    choices: [{ value: "scoped", label: "p1 S/M" }, ...STEP_CHOICES],
  },
  { key: "check", label: "Check PRs", choices: STEP_CHOICES },
  { key: "review", label: "Review PRs", choices: STEP_CHOICES },
  { key: "address", label: "Address review", choices: STEP_CHOICES },
  { key: "fix", label: "Fix failing checks", choices: STEP_CHOICES },
  { key: "conflicts", label: "Resolve conflicts", choices: STEP_CHOICES },
  { key: "ready", label: "Mark ready", choices: STEP_CHOICES },
  { key: "merge", label: "Merge", choices: [{ value: "auto", label: "auto" }, ...STEP_CHOICES] },
  {
    key: "merge_method",
    label: "Merge method",
    choices: [
      { value: "auto", label: "allowed, squash first" },
      { value: "squash", label: "squash" },
      { value: "merge", label: "merge commit" },
      { value: "rebase", label: "rebase" },
    ],
  },
  {
    key: "delete_branch",
    label: "Delete branch after merge",
    choices: [
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ],
  },
  {
    key: "harness",
    label: "Harness",
    choices: [
      { value: "round-robin", label: "round robin" },
      { value: "claude-code", label: "claude-code" },
      { value: "codex", label: "codex" },
    ],
  },
  { key: "large_diff", label: "Large diff asks above (lines)" },
];

/** A recorded change: who made it, from where, and the value before and after. */
export type SettingChange = {
  repo: string;
  key: SettingKey | "reset";
  from: string | null;
  to: string | null;
  by: "page" | "chat";
  at: number;
};

/** What the settings page and get_repo_settings show for a repo. */
export type RepoSettingsView = {
  repo: string;
  private: boolean;
  settings: RepoSettings;
  defaults: RepoSettings;
  overrides: RepoOverrides;
};
