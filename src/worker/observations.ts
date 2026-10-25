import { existsSync, readFileSync } from "node:fs";
import { arch, hostname, platform, release } from "node:os";
import { join } from "node:path";
import type { WorkerDetails } from "../shared/jobs.ts";
import { runIn } from "./update.ts";

/** Only explicitly selected command output is reported; no environment or auth output. */
export async function identity(root: string): Promise<WorkerDetails> {
  const run = runIn(root);
  const [commit, claude, codex] = await Promise.all([
    run("git", ["rev-parse", "HEAD"]),
    run("claude", ["--version"]),
    run("codex", ["--version"]),
  ]);
  const version = (r: { code: number; out: string }) =>
    r.code === 0 ? r.out.split("\n")[0]?.slice(0, 200) : undefined;
  const buildCommit = join(root, "fio.commit");
  return {
    name: hostname().replace(/\.local$/, ""),
    platform: `${platform()} ${release()} ${arch()}`,
    commit:
      commit.code === 0
        ? commit.out
        : existsSync(buildCommit)
          ? readFileSync(buildCommit, "utf8").trim()
          : undefined,
    started_at: Date.now(),
    versions: { "claude-code": version(claude), codex: version(codex) },
  };
}
