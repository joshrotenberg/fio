import type { ActionKind, ActionStore } from "./actions.ts";
import type { GitHub } from "./github.ts";
import type { JobStore } from "./jobs.ts";

/**
 * The stale sweep: Needs you items whose issue or pull request has closed or merged are
 * retired, so the feed does not ask about work that is over. Watch proposals retire in the
 * watch pass itself; this covers job attention items, writes waiting for confirmation, and
 * failed writes.
 */

export type TargetState = "open" | "closed" | "merged";

export type Retired = {
  kind: "attention" | "write";
  /** The job id and item id for attention, the action id for a write. */
  id: string;
  target: string;
  /** What happened to the item: the answer recorded, or "dismissed". */
  outcome: string;
};

/** Failed writes show in Needs you for a day; older ones are already out of the feed. */
const FAILED_WINDOW_MS = 24 * 3600_000;
const BATCH = 50;

/** Writes that cannot apply to a closed target; a comment or a label still can. */
const MOOT_WHEN_CLOSED: ActionKind[] = [
  "merge_pull_request",
  "merge_pr",
  "ready_pr",
  "close_issue",
];

const REF = /\b([\w.-]+\/[\w.-]+)#(\d+)\b/g;

/** `owner/repo#N` references in a piece of text, in order, without repeats. */
export function refsIn(text: string): string[] {
  return [...new Set([...text.matchAll(REF)].map((m) => `${m[1]}#${m[2]}`))];
}

const ref = (repo: unknown, n: unknown) => {
  const num = Number(n);
  return typeof repo === "string" &&
    /^[\w.-]+\/[\w.-]+$/.test(repo) &&
    Number.isInteger(num) &&
    num > 0
    ? `${repo}#${num}`
    : undefined;
};

/**
 * The state of each `owner/repo#N`, by batched GraphQL lookups. A target GitHub cannot find,
 * or a batch that fails, is left out, so its items are kept.
 */
export async function targetStates(
  gh: GitHub,
  targets: string[],
): Promise<Map<string, TargetState>> {
  const out = new Map<string, TargetState>();
  for (let offset = 0; offset < targets.length; offset += BATCH) {
    const batch = targets.slice(offset, offset + BATCH);
    const fields = batch.map((t, i) => {
      const [full, n] = t.split("#");
      const [owner, name] = (full ?? "").split("/");
      return `t${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { item: issueOrPullRequest(number: ${Number(n)}) { __typename ... on Issue { state } ... on PullRequest { state } } }`;
    });
    const data = await gh
      .graphql<Record<string, { item: { state?: string } | null } | null>>(
        `query { ${fields.join("\n")} }`,
        {},
        { allowNotFound: true },
      )
      .catch(() => null);
    if (!data) continue;
    for (const [i, t] of batch.entries()) {
      const state = data[`t${i}`]?.item?.state;
      if (state === "OPEN") out.set(t, "open");
      else if (state === "MERGED") out.set(t, "merged");
      else if (state === "CLOSED") out.set(t, "closed");
    }
  }
  return out;
}

const answerFor = (states: TargetState[]) =>
  states.every((s) => s === "merged") ? "(closed: merged)" : "(closed)";

/** One sweep: look up every open item's target and retire the ones whose target is over. */
export async function sweepStale(
  deps: { github: GitHub; jobs: JobStore; actions?: ActionStore },
  now = Date.now(),
): Promise<Retired[]> {
  const attention = deps.jobs.openAttention().flatMap((job) => {
    const own = ref(job.input.repo ?? job.project, job.input.number);
    return (job.result?.attention ?? [])
      .filter((a) => a.answer === null)
      .map((a) => ({ job: job.id, item: a.id, targets: own ? [own] : refsIn(a.text) }))
      .filter((a) => a.targets.length);
  });
  const writes = (deps.actions?.open(now - FAILED_WINDOW_MS) ?? []).flatMap((a) => {
    const target = ref(a.input.repo, a.input.number);
    if (!target) return [];
    if (a.status === "proposed" && !MOOT_WHEN_CLOSED.includes(a.kind)) return [];
    return [{ id: a.id, target }];
  });
  const targets = [
    ...new Set([...attention.flatMap((a) => a.targets), ...writes.map((w) => w.target)]),
  ];
  if (!targets.length) return [];
  const states = await targetStates(deps.github, targets);
  const retired: Retired[] = [];
  for (const a of attention) {
    const s = a.targets.map((t) => states.get(t));
    // An item retires only when every target it names is known to be over.
    if (s.some((x) => x === undefined || x === "open")) continue;
    // A person may have answered while the GitHub lookup was in flight.
    const current = deps.jobs.get(a.job)?.result?.attention.find((item) => item.id === a.item);
    if (!current || current.answer !== null) continue;
    const answer = answerFor(s as TargetState[]);
    deps.jobs.answer(a.job, a.item, answer);
    retired.push({
      kind: "attention",
      id: `${a.job}/${a.item}`,
      target: a.targets.join(", "),
      outcome: answer,
    });
  }
  for (const w of writes) {
    const s = states.get(w.target);
    if (s !== "closed" && s !== "merged") continue;
    deps.actions?.dismiss(w.id);
    retired.push({ kind: "write", id: w.id, target: w.target, outcome: `dismissed (${s})` });
  }
  return retired;
}
