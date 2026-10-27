import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mergedHead, mergeOutcome } from "../src/shared/merge.ts";
import { plainMerge } from "../src/worker/kinds/plain_merge.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const ident = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/**
 * An origin with `main` and a `feat` branch that both appended a line to README.md (union
 * merged) and, when `clash` is set, both changed notes.txt (a real conflict). Returns a clone
 * to merge in and the feat head.
 */
function fixture(clash = false) {
  const origin = mkdtempSync(join(tmpdir(), "fio-merge-"));
  const work = mkdtempSync(join(tmpdir(), "fio-merge-wt-"));
  dirs.push(origin, work);
  const g = (cwd: string, ...a: string[]) =>
    execFileSync("git", ["-C", cwd, ...a], {
      encoding: "utf8",
      env: { ...process.env, ...ident },
    }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, ".gitattributes"), "README.md merge=union\n");
  writeFileSync(join(origin, "README.md"), "# x\n\n- a\n");
  writeFileSync(join(origin, "notes.txt"), "one\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "init");
  g(origin, "checkout", "-q", "-b", "feat");
  writeFileSync(join(origin, "README.md"), "# x\n\n- a\n- b\n");
  if (clash) writeFileSync(join(origin, "notes.txt"), "feat\n");
  g(origin, "commit", "-q", "-am", "feat");
  const sha = g(origin, "rev-parse", "HEAD");
  g(origin, "checkout", "-q", "main");
  writeFileSync(join(origin, "README.md"), "# x\n\n- a\n- c\n");
  if (clash) writeFileSync(join(origin, "notes.txt"), "main\n");
  g(origin, "commit", "-q", "-am", "main");
  execFileSync("git", ["clone", "-q", origin, join(work, "w")]);
  const events: string[] = [];
  const ctx: KindContext = {
    job: {} as KindContext["job"],
    signal: new AbortController().signal,
    dataDir: "/tmp",
    rules: "",
    env: ident,
    emit: (e) => events.push(e.text),
    repoPath: () => join(work, "w"),
  };
  return { origin, wt: join(work, "w"), sha, ctx, g };
}

describe("plainMerge", () => {
  it("merges two README additions with no model, checks, and pushes", async () => {
    const f = fixture();
    const r = await plainMerge.run(
      { repo: "x/y", branch: "feat", sha: f.sha, base: "main", command: "true" },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("pushed");
    const head = mergedHead(r.done);
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(head);
    expect(f.g(f.origin, "rev-parse", `${head}^1`)).toBe(f.sha);
    expect(f.g(f.origin, "show", "feat:README.md")).toBe("# x\n\n- a\n- b\n- c");
  });

  it("reports the conflicted files and leaves the branch alone", async () => {
    const f = fixture(true);
    const r = await plainMerge.run(
      { repo: "x/y", branch: "feat", sha: f.sha, base: "main", command: "true" },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("conflict");
    expect(r.done).toContain("Conflicted files: notes.txt");
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(f.sha);
    expect(f.g(f.wt, "status", "--porcelain")).toBe("");
  });

  it("does not push when the check fails after a clean merge", async () => {
    const f = fixture();
    const r = await plainMerge.run(
      { repo: "x/y", branch: "feat", sha: f.sha, base: "main", command: "echo broke && exit 1" },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("fail");
    expect(r.blockers).toContain("broke");
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(f.sha);
  });

  it("reports a branch that moved instead of forcing it", async () => {
    const f = fixture();
    f.g(f.origin, "checkout", "-q", "feat");
    writeFileSync(join(f.origin, "later.txt"), "x\n");
    f.g(f.origin, "add", ".");
    f.g(f.origin, "commit", "-q", "-m", "later");
    const later = f.g(f.origin, "rev-parse", "HEAD");
    f.g(f.origin, "checkout", "-q", "main");
    const r = await plainMerge.run(
      { repo: "x/y", branch: "feat", sha: f.sha, base: "main", command: "true" },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("moved");
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(later);
    expect(readFileSync(join(f.origin, "README.md"), "utf8")).toBe("# x\n\n- a\n- c\n");
  });

  it("leaves a branch moved to an ancestor of the merge, which a plain push would accept", async () => {
    const f = fixture();
    // The branch is reset to main, dropping the feature; main is an ancestor of the merge.
    const main = f.g(f.origin, "rev-parse", "main");
    f.g(f.origin, "update-ref", "refs/heads/feat", main);
    const r = await plainMerge.run(
      { repo: "x/y", branch: "feat", sha: f.sha, base: "main", command: "true" },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("moved");
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(main);
  });

  it("leaves a branch rewound while the check runs", async () => {
    const f = fixture();
    const main = f.g(f.origin, "rev-parse", "main");
    const r = await plainMerge.run(
      {
        repo: "x/y",
        branch: "feat",
        sha: f.sha,
        base: "main",
        command: `git -C '${f.origin}' update-ref refs/heads/feat ${main}`,
      },
      f.ctx,
    );
    expect(mergeOutcome(r.done)).toBe("moved");
    expect(f.g(f.origin, "rev-parse", "feat")).toBe(main);
  });
});
