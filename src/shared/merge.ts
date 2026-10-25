/** How a plain merge of the default branch into a PR ended, from the first line of its report. */
export type MergeOutcome = "pushed" | "conflict" | "fail" | "moved";

/** `MERGE: pushed <sha>`, `MERGE: conflict`, `MERGE: fail`, or `MERGE: moved`. */
export function mergeOutcome(done: string): MergeOutcome | undefined {
  const m = /^\s*MERGE:\s*(pushed|conflict|fail|moved)\b/i.exec(done);
  return m ? (m[1]?.toLowerCase() as MergeOutcome) : undefined;
}

/** The new head a pushed plain merge reports. */
export function mergedHead(done: string): string | undefined {
  return /^\s*MERGE:\s*pushed\s+([0-9a-f]{7,40})/i.exec(done)?.[1];
}
