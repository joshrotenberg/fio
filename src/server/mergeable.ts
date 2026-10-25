import type { GitHub } from "./github.ts";

/**
 * Whether GitHub would take a merge right now, read fresh before every merge call. The
 * dashboard's mergeable flag can be minutes old, and GitHub computes mergeability lazily, so a
 * first read can say `unknown` while it works it out.
 */

/** States GitHub merges: clean, or clean apart from hooks or non-required checks. */
const MERGE_READY = ["clean", "has_hooks", "unstable"];

export type Gate =
  | { kind: "ok"; sha: string }
  /** GitHub has not computed it yet: ask again later, not a failure. */
  | { kind: "wait"; reason: string }
  | { kind: "conflict"; reason: string }
  /** The head is not the one the decision was made on. */
  | { kind: "moved"; sha: string; reason: string }
  /** Closed, merged, blocked, behind, or another state GitHub would refuse. */
  | { kind: "refused"; reason: string };

export type PullRow = {
  state: string;
  merged: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  head: { sha: string };
};

/** Read the PR and classify it. */
export async function mergeGate(
  gh: GitHub,
  repo: string,
  number: number,
  pinned = "",
): Promise<Gate> {
  return classify(await gh.rest<PullRow>(`/repos/${repo}/pulls/${number}`), pinned);
}

/** A REST pull request row as a gate; `pinned`, when set, is the head the merge was decided on. */
export function classify(pr: PullRow, pinned = ""): Gate {
  if (pr.merged || pr.state !== "open")
    return { kind: "refused", reason: pr.merged ? "already merged" : pr.state };
  if (pinned && pr.head.sha !== pinned)
    return {
      kind: "moved",
      sha: pr.head.sha,
      reason: `head moved from ${pinned.slice(0, 7)} to ${pr.head.sha.slice(0, 7)}`,
    };
  const state = pr.mergeable_state ?? "unknown";
  if (state === "dirty" || pr.mergeable === false)
    return { kind: "conflict", reason: "merge conflicts" };
  if (state === "unknown" || pr.mergeable == null)
    return { kind: "wait", reason: "GitHub has not computed mergeability yet" };
  if (!MERGE_READY.includes(state)) return { kind: "refused", reason: `mergeable state ${state}` };
  return { kind: "ok", sha: pr.head.sha };
}

/**
 * The status and message of a GitHub error, short enough for a card: "405 Pull Request has
 * merge conflicts". Errors that are not from GitHub come back as their message.
 */
export function githubError(e: unknown): { status: number | null; message: string } {
  const text = e instanceof Error ? e.message : String(e);
  const m = /^GitHub (\d{3}) for [^:]+(?::\s*([\s\S]*))?$/.exec(text);
  if (!m) return { status: null, message: text };
  const status = Number(m[1]);
  const rest = m[2]?.trim() ?? "";
  let message = rest;
  try {
    const body = JSON.parse(rest) as { message?: string };
    if (body.message) message = body.message;
  } catch {
    // Cut off at the length limit, or not JSON: the message field if it is there, else the text.
    const field = /"message"\s*:\s*"([^"]*)"/.exec(rest);
    if (field?.[1]) message = field[1];
  }
  return { status, message: message ? `${status} ${message}` : String(status) };
}

/** A merge call GitHub refused because of conflicts. */
export function isConflict(e: { status: number | null; message: string }): boolean {
  return e.status === 405 && /merge conflict/i.test(e.message);
}

/** A merge call GitHub refused because the head is not the pinned sha. */
export function isMoved(e: { status: number | null; message: string }): boolean {
  return e.status === 409 || /head branch was modified/i.test(e.message);
}
