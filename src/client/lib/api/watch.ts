import type { Dependency } from "../../../shared/dependencies.ts";
import type { ProposalContext } from "../../../shared/proposals.ts";
import type { Release } from "../../../shared/releases.ts";
import type { SettingChange } from "../../../shared/settings.ts";
import { req } from "./http.ts";

export type WatchView = {
  /** The last stale sweep of Needs you: items retired because their target closed or merged. */
  sweep?: {
    at: number;
    retired: { kind: "attention" | "write"; id: string; target: string; outcome: string }[];
  } | null;
  last: {
    at: number;
    error: string | null;
    candidates: {
      repo: string;
      action: string;
      number: number;
      title: string;
      verdict: string;
      rule: string;
      reason: string;
    }[];
  } | null;
  work: {
    tags?: string[];
    id: string;
    repo: string;
    action: string;
    number: number;
    title: string;
    url: string;
    verdict: string;
    rule: string;
    reason: string;
    status: string;
    job_id: string | null;
    dependency?: Dependency;
    release?: Release;
    release_check?: string;
    context?: ProposalContext;
    /** Why the last attempt did not land, with GitHub's status and message. */
    error: string | null;
    /** Which pass recorded it: "timer", "request", "chat", or "after job <id>". */
    pass?: string;
    updated_at: number;
  }[];
  /** Recent changes to repo settings, newest first. */
  settings_changes?: SettingChange[];
};

/** The watch loop and its work items. */
export const watchApi = {
  watch: () => req<WatchView>("/api/watch"),
  mergeDependencies: (ids: string[]) =>
    req<{ work: WatchView["work"] }>("/api/work/dependencies/approve", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  work: (id: string, what: "approve" | "dismiss") =>
    req<unknown>(`/api/work/${id}/${what}`, { method: "POST" }),
};
