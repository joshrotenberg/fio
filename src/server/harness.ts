/**
 * Which harness does a piece of agent work. Round robin by jobs assigned this calendar
 * month, across the harnesses some live worker can run, so both subscriptions stay in use.
 * Weights and budget awareness can come later; the choice is recorded on the job either way.
 */

export const HARNESSES = ["claude-code", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];

/** The credential a worker must declare to run each harness. */
export const HARNESS_CREDENTIAL: Record<Harness, string> = {
  "claude-code": "claude",
  codex: "codex",
};

export function chooseHarness(
  available: Harness[],
  usedThisMonth: Record<string, number>,
  prefer?: Harness,
): Harness | undefined {
  if (prefer && available.includes(prefer)) return prefer;
  const ordered = [...available].sort(
    (a, b) =>
      (usedThisMonth[a] ?? 0) - (usedThisMonth[b] ?? 0) ||
      HARNESSES.indexOf(a) - HARNESSES.indexOf(b),
  );
  return ordered[0];
}

/** The other harness, for a review of work the first one built. */
export function otherHarness(h: Harness, available: Harness[]): Harness | undefined {
  return available.find((x) => x !== h) ?? (available.includes(h) ? h : undefined);
}

export function monthStart(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
