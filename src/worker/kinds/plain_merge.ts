import { z } from "zod";
import type { JobReportInput } from "../../shared/jobs.ts";
import { checkCommand, sh } from "./check.ts";
import { type JobKind, tail } from "./types.ts";

const Input = z.object({
  repo: z.string().describe("owner/name"),
  branch: z.string().min(1),
  sha: z.string().min(1),
  /** The default branch to merge in. */
  base: z.string().min(1),
  /** Overrides the detected check command. */
  command: z.string().optional(),
  timeout_s: z.number().int().min(1).max(7200).default(1800),
});

type MergeReport = JobReportInput & { done: string };

const report = (done: string, o: Partial<MergeReport> = {}): MergeReport => ({
  done,
  next: "",
  blockers: "",
  decisions: "",
  snippet: "",
  attention: [],
  ...o,
});

/**
 * Merge the default branch into a PR's branch with git alone, no model: rerere replays
 * resolutions recorded in this clone, and `.gitattributes` may name the `union` driver for
 * prose files. A clean merge runs the repo's check and pushes when it passes. The first line
 * of the report is `MERGE: pushed <sha>`, `MERGE: conflict` (files on the next line),
 * `MERGE: fail` (the check failed after a clean merge, or there was nothing to merge), or
 * `MERGE: moved` (the branch moved while the job ran).
 */
export const plainMerge = {
  name: "plain_merge",
  needs: (input) => {
    const p = Input.safeParse(input);
    return p.success ? { repos: [p.data.repo] } : {};
  },
  async run(raw, ctx): Promise<MergeReport> {
    const input = Input.parse(raw);
    const cwd = ctx.repoPath(input.repo);
    const lines: string[] = [];
    const run = (cmd: string, timeout = 300) => sh(cmd, cwd, ctx, lines, timeout);
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    ctx.emit({
      type: "status",
      text: `merging ${input.base} into ${input.repo} ${input.branch} at ${input.sha.slice(0, 7)}`,
      data: {},
    });
    if (
      (await run(
        `git fetch --quiet origin ${q(input.branch)} ${q(input.base)} && git checkout --quiet --detach ${q(input.sha)}`,
      )) !== 0
    )
      throw new Error(`could not check out ${input.sha}: ${tail(lines, 5)}`);
    const start = lines.length;
    const merged = await run(`git merge --no-edit origin/${q(input.base)}`);
    if (merged !== 0) {
      // rerere with autoUpdate stages the files it resolved from an earlier recording; what is
      // still unmerged is the conflict an agent has to resolve.
      const unmerged: string[] = [];
      await sh("git diff --name-only --diff-filter=U", cwd, ctx, unmerged, 60);
      if (unmerged.length) {
        await run("git merge --abort");
        return report(`MERGE: conflict\nConflicted files: ${unmerged.join(", ")}`, {
          next: "Resolve the conflicts with an agent.",
          blockers: tail(lines.slice(start), 15),
          snippet: unmerged.join(", "),
        });
      }
      if ((await run("git -c core.editor=true commit --no-edit")) !== 0) {
        await run("git merge --abort");
        throw new Error(`could not commit the merge: ${tail(lines, 5)}`);
      }
    }
    const head: string[] = [];
    await sh("git rev-parse HEAD", cwd, ctx, head, 60);
    const sha = head.at(-1)?.trim() ?? "";
    if (sha === input.sha)
      return report("MERGE: fail\nNothing to merge: the branch already has the default branch.", {
        next: "Resolve the conflict with an agent; git found nothing to merge.",
      });
    const command = input.command ?? checkCommand(cwd);
    let checked = "no check command for this repo";
    if (command) {
      ctx.emit({ type: "status", text: command, data: {} });
      const from = lines.length;
      const code = await run(command, input.timeout_s);
      const out = lines.slice(from);
      if (ctx.signal.aborted || code >= 128)
        throw new Error(`checks did not finish: \`${command}\` ended with code ${code}`);
      if (code !== 0)
        return report(
          `MERGE: fail\nThe merge was clean, but \`${command}\` exited ${code} after it.`,
          { next: "Fix what the merge broke with an agent.", blockers: tail(out, 25) },
        );
      checked = `\`${command}\` passed`;
    }
    // The merge descends from input.sha, so updating a branch still at input.sha is a fast
    // forward. The lease makes the update conditional on the remote branch still being
    // input.sha, checked by the remote at push time: a branch moved to any other commit (even
    // an ancestor of the merge, which a plain push would accept) is left alone.
    const ref = `refs/heads/${input.branch}`;
    if ((await run(`git merge-base --is-ancestor ${q(input.sha)} HEAD`, 60)) !== 0)
      throw new Error(`the merge does not descend from ${input.sha}`);
    if (
      (await run(
        `git push --quiet --force-with-lease=${q(`${ref}:${input.sha}`)} origin ${q(`HEAD:${ref}`)}`,
      )) !== 0
    ) {
      const remote: string[] = [];
      await sh(`git ls-remote origin ${q(ref)}`, cwd, ctx, remote, 60);
      const now = remote.at(-1)?.split(/\s+/)[0] ?? "";
      if (now && now !== input.sha)
        return report(`MERGE: moved\nThe branch moved to ${now.slice(0, 7)} while merging.`);
      throw new Error(`could not push the merge: ${tail(lines, 5)}`);
    }
    return report(
      `MERGE: pushed ${sha}\nMerged origin/${input.base} into ${input.branch} with no model; ${checked}.`,
      { snippet: `merged ${input.base} into ${input.branch} at ${sha.slice(0, 7)}` },
    );
  },
} satisfies JobKind;
