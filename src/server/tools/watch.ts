import { z } from "zod";
import type { DashboardCache } from "../github.ts";
import type { Watch } from "../watch.ts";

import { type Tool, tool } from "./shared.ts";

/** Acting on the watch loop's proposals from the chat, the same as the panel's buttons. */
export function watchTools(watch: Watch, dashboard: DashboardCache): Tool[] {
  return [
    tool(
      "run_watch",
      "Run the watch loop now on fresh repo state. dry (the default) only shows the plan: each candidate with its verdict (act, ask, skip), rule, and reason. dry false runs a tick, the same as the timer: acts are queued and asks proposed.",
      z.object({ dry: z.boolean().default(true) }),
      async ({ dry }) => {
        const d = await dashboard.get(true);
        const touched = dry ? [] : await watch.tick(d, Date.now(), "chat");
        const candidates = dry ? watch.preview(d) : (watch.last?.candidates ?? []);
        return {
          dry,
          error: d.error,
          candidates: candidates.map((c) => ({
            repo: `${c.repo.owner}/${c.repo.name}`,
            action: c.action,
            number: c.number,
            title: c.title,
            ...c.decision,
          })),
          touched: touched.map((w) => ({
            id: w.id,
            status: w.status,
            action: w.action,
            repo: w.repo,
            number: w.number,
            title: w.title,
            job_id: w.job_id,
          })),
        };
      },
    ),
    tool(
      "list_work",
      "What the watch loop proposed, queued, or skipped lately, with reasons. Context contains the target facts, current-head verdicts, recommendation, related items, and what approval and dismissal do. Open proposals always come first and in full. error is why the last attempt did not land, with GitHub's status and message.",
      z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      async ({ limit }) =>
        [...watch.proposals(), ...watch.list(limit).filter((w) => w.status !== "proposed")].map(
          (w) => ({
            id: w.id,
            status: w.status,
            action: w.action,
            repo: w.repo,
            number: w.number,
            title: w.title,
            rule: w.rule,
            reason: w.status === "proposed" ? (w.context?.waiting ?? w.reason) : w.reason,
            context: w.context,
            url: w.url,
            job_id: w.job_id,
            error: w.error,
          }),
        ),
    ),
    tool(
      "approve_work",
      "Approve a proposal from the watch loop by id (a prefix is enough): merges or marks ready immediately, or queues the job described by context.approve.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const full = watch.findProposal(id);
        if (!full) throw new Error(`no open proposal matching ${id}`);
        const w = await watch.approve(full.id);
        return {
          id: w?.id,
          status: w?.status,
          job_id: w?.job_id,
          action: full.action,
          repo: full.repo,
          number: full.number,
          title: full.title,
        };
      },
    ),
    tool(
      "dismiss_work",
      "Dismiss a proposal from the watch loop by id (a prefix is enough); it stays dismissed for a week.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const full = watch.findProposal(id);
        if (!full) throw new Error(`no open proposal matching ${id}`);
        return {
          id: full.id,
          status: watch.dismiss(full.id)?.status,
          action: full.action,
          repo: full.repo,
          number: full.number,
          title: full.title,
        };
      },
    ),
  ];
}
