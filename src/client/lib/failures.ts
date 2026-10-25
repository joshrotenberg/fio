/**
 * Repeated failures of the same thing, folded into one. The same write or job failing again on
 * the same target is one problem with a count, not a new card each time; and a later success
 * on that target means the problem is gone.
 */
export type Outcome = { key: string; at: number; ok: boolean };

export type Folded<T> = { latest: T; count: number; first_at: number; all: T[] };

export function foldFailures<T>(items: T[], outcome: (x: T) => Outcome): Folded<T>[] {
  const lastOk = new Map<string, number>();
  for (const x of items) {
    const o = outcome(x);
    if (o.ok) lastOk.set(o.key, Math.max(lastOk.get(o.key) ?? 0, o.at));
  }
  const groups = new Map<
    string,
    { latest: T; at: number; count: number; first_at: number; all: T[] }
  >();
  for (const x of items) {
    const o = outcome(x);
    if (o.ok || o.at <= (lastOk.get(o.key) ?? 0)) continue;
    const g = groups.get(o.key);
    if (!g) groups.set(o.key, { latest: x, at: o.at, count: 1, first_at: o.at, all: [x] });
    else {
      g.count += 1;
      g.all.push(x);
      g.first_at = Math.min(g.first_at, o.at);
      if (o.at > g.at) {
        g.latest = x;
        g.at = o.at;
      }
    }
  }
  return [...groups.values()].map(({ latest, count, first_at, all }) => ({
    latest,
    count,
    first_at,
    all,
  }));
}

/** Writes that act on a PR as a whole: the watch loop's and the chat's merges are one. */
const PR_WRITES: Record<string, string> = {
  merge_pr: "merge",
  merge_pull_request: "merge",
  ready_pr: "ready",
};

/**
 * A write is the same write when its kind and input match, apart from the head it pinned. A
 * merge or mark-ready is the same write for the same PR, however it was asked for, so a merge
 * from the chat settles a failed merge from the watch loop.
 */
export function writeKey(kind: string, input: Record<string, unknown>): string {
  const pr = PR_WRITES[kind];
  if (pr) return `${pr}|${String(input.repo ?? "")}#${String(input.number ?? "")}`;
  const { sha: _, ...rest } = input;
  return `${kind}|${stable(rest)}`;
}

/**
 * A job is the same work when it does the same watch action on the same repo and number,
 * whichever harness ran it; other jobs match on kind and input.
 */
export function jobKey(j: { kind: string; project: string; input: Record<string, unknown> }) {
  const action = j.input.action;
  return typeof action === "string"
    ? `job|${action}|${j.project}|${String(j.input.number ?? "")}`
    : `${j.kind}|${j.project}|${stable(j.input)}`;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/**
 * A failure in a sentence: GitHub's own message instead of the method, path and JSON body
 * (`GitHub 405 for PUT /repos/o/r/pulls/1/merge: {"message":"..."}`), else the first line.
 */
export function errorMessage(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  const m = s.match(/^GitHub (\d{3}) for \w+ \S+: (\{[\s\S]*\})$/);
  if (m) {
    try {
      const body = JSON.parse(m[2] as string) as { message?: unknown };
      if (typeof body.message === "string" && body.message)
        return `GitHub ${m[1]}: ${body.message}`;
    } catch {}
  }
  const line = s.split("\n")[0] ?? "";
  return line ? (line.length > 200 ? `${line.slice(0, 200)}...` : line) : "unknown error";
}

/** Failures that may go through on a second try: GitHub 5xx, timeouts, dropped connections. */
export function transient(raw: string | null | undefined): boolean {
  return /^GitHub 5\d\d\b|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up/i.test(
    (raw ?? "").trim(),
  );
}
