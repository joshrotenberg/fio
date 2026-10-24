import type { z } from "zod";
import type {
  Action,
  CloseIssue,
  Comment,
  FileIssue,
  MergePull,
  OpenPull,
  RepoRef,
  SetLabels,
} from "./actions.ts";
import type { GitHub } from "./github.ts";
import { githubError, mergeGate } from "./mergeable.ts";
import type { RepoList } from "./repos.ts";

/**
 * The writes behind a confirmed action, one per kind proposed from the chat. Only the confirm
 * endpoint calls this, after ActionStore has recorded the confirmation. The repo list kinds
 * change fio's own table, not GitHub.
 */
export async function performWrite(
  gh: GitHub,
  a: Action,
  repos?: RepoList,
): Promise<Record<string, unknown>> {
  switch (a.kind) {
    case "file_issue": {
      const i = a.input as z.infer<typeof FileIssue>;
      const created = await gh.post<{ number: number; html_url: string }>(
        `/repos/${i.repo}/issues`,
        { title: i.title, body: i.body, labels: i.labels },
      );
      return { number: created.number, url: created.html_url };
    }
    case "comment_on_issue": {
      const i = a.input as z.infer<typeof Comment>;
      const c = await gh.post<{ html_url: string }>(
        `/repos/${i.repo}/issues/${i.number}/comments`,
        { body: i.body },
      );
      return { url: c.html_url };
    }
    case "set_labels": {
      const i = a.input as z.infer<typeof SetLabels>;
      const base = `/repos/${i.repo}/issues/${i.number}/labels`;
      if (i.add.length) await gh.post(base, { labels: i.add });
      for (const l of i.remove) {
        // A label that is not on the issue is already removed.
        await gh.request("DELETE", `${base}/${encodeURIComponent(l)}`).catch((e: unknown) => {
          if (!(e instanceof Error && /\b404\b/.test(e.message))) throw e;
        });
      }
      return { url: issueUrl(i.repo, i.number), added: i.add, removed: i.remove };
    }
    case "close_issue": {
      const i = a.input as z.infer<typeof CloseIssue>;
      if (i.comment.trim())
        await gh.post(`/repos/${i.repo}/issues/${i.number}/comments`, { body: i.comment });
      const r = await gh.request<{ html_url: string; state: string }>(
        "PATCH",
        `/repos/${i.repo}/issues/${i.number}`,
        { state: "closed", state_reason: i.reason },
      );
      return { url: r.html_url ?? issueUrl(i.repo, i.number), state: r.state ?? "closed" };
    }
    case "create_pull_request": {
      const i = a.input as z.infer<typeof OpenPull>;
      const base =
        i.base || (await gh.rest<{ default_branch: string }>(`/repos/${i.repo}`)).default_branch;
      const p = await gh.post<{ number: number; html_url: string }>(`/repos/${i.repo}/pulls`, {
        title: i.title,
        body: i.body,
        head: i.head,
        base,
        draft: i.draft,
      });
      return { number: p.number, url: p.html_url };
    }
    case "merge_pull_request": {
      const i = a.input as z.infer<typeof MergePull>;
      // Read fresh: a PR that conflicts, is not computed yet, or moved never reaches the merge call.
      const gate = await mergeGate(gh, i.repo, i.number, i.sha);
      if (gate.kind === "moved")
        throw new Error(`not merged: ${gate.reason} since the proposal; propose the merge again`);
      if (gate.kind !== "ok")
        throw new Error(
          `not merged: ${gate.reason}${gate.kind === "conflict" ? "; resolve them first" : gate.kind === "wait" ? "; try again shortly" : ""}`,
        );
      const merged = await gh
        .request<{ merged: boolean; sha: string }>(
          "PUT",
          `/repos/${i.repo}/pulls/${i.number}/merge`,
          { merge_method: i.method, ...(i.sha ? { sha: i.sha } : {}) },
        )
        .catch((e: unknown) => {
          throw new Error(`not merged: ${githubError(e).message}`);
        });
      if (i.branch)
        await gh
          .request("DELETE", `/repos/${i.repo}/git/refs/heads/${encodeRef(i.branch)}`)
          .catch(() => {});
      return {
        url: `https://github.com/${i.repo}/pull/${i.number}`,
        merged: merged.merged,
        sha: merged.sha,
      };
    }
    case "add_repo":
    case "remove_repo": {
      const { repo } = a.input as z.infer<typeof RepoRef>;
      if (!repos) throw new Error("no repo list to change");
      const changed = a.kind === "add_repo" ? repos.add(repo) : repos.remove(repo);
      if (!changed)
        throw new Error(`${repo} is ${a.kind === "add_repo" ? "already" : "not"} in the list`);
      return { url: `https://github.com/${repo}`, repos: repos.list() };
    }
    default:
      throw new Error(`${a.kind} is not confirmed from the chat`);
  }
}

/** The line the conversation keeps for a resolved action, so every device sees what happened. */
export function writeNote(a: Action): string {
  if (a.status !== "done") return `${a.summary}: ${a.status}${a.error ? ` (${a.error})` : ""}`;
  const url = String(a.result?.url ?? "");
  switch (a.kind) {
    case "file_issue":
      return `Filed ${url}: ${String(a.input.title ?? "")}`;
    case "comment_on_issue":
      return `Commented: ${url}`;
    case "set_labels":
      return `${a.summary}: done (${url})`;
    case "close_issue":
      return `Closed ${url}`;
    case "create_pull_request":
      return `Opened ${url}: ${String(a.input.title ?? "")}`;
    case "merge_pull_request":
      return `Merged ${url}${a.result?.sha ? ` as ${String(a.result.sha).slice(0, 7)}` : ""}`;
    case "add_repo":
      return `Added ${String(a.input.repo)} to the repos fio manages`;
    case "remove_repo":
      return `Removed ${String(a.input.repo)} from the repos fio manages`;
    default:
      return `${a.summary}: done`;
  }
}

/** A branch name as URL path segments: `#` and `%` are legal in refs and must not be read as URL syntax. */
export function encodeRef(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function issueUrl(repo: string, n: number): string {
  return `https://github.com/${repo}/issues/${n}`;
}
