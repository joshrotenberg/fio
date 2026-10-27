import { z } from "zod";
import type { RepoProfiles } from "../repoprofile.ts";

import { Repo, type Tool, tool } from "./shared.ts";

/** Repo profiles (#133): what jobs in a repo get ahead of their task. */
export function profileTools(profiles: RepoProfiles, seed: (repo: string) => boolean): Tool[] {
  return [
    tool(
      "get_repo_profile",
      "What fio has learned about a repo, as every job there reads it: commands, conventions, hot files, gotchas, and toolchain, with recent revisions and the job each came from. A repo with no profile yet has a seed queued.",
      z.object({
        repo: Repo,
        revisions: z.number().int().min(0).max(20).default(5),
      }),
      async ({ repo, revisions }) => {
        const queued = !profiles.seeded(repo) && seed(repo);
        const p = profiles.get(repo);
        if (!p)
          return {
            repo,
            profile: null,
            note: queued
              ? "no profile yet; a seed is queued"
              : "no profile yet, and no new seed queued (not a managed repo, or one was queued within the hour)",
          };
        return {
          ...p,
          ...(queued ? { note: "the baseline seed is queued" } : {}),
          revisions: profiles.revisions(repo, revisions).map(({ n, source, job_id, at }) => ({
            n,
            source,
            job_id,
            at: new Date(at).toISOString(),
          })),
        };
      },
    ),
  ];
}
