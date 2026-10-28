import { z } from "zod";
import { DEFAULT_RESEARCH_BUDGET, ResearchStatus, StartResearch } from "../../shared/research.ts";
import type { ActionStore } from "../actions.ts";
import {
  activeResearchJob,
  describeResearch,
  needsConfirmation,
  startResearch,
} from "../agents/research.ts";
import type { JobStore } from "../jobs.ts";
import type { ResearchStore } from "../research.ts";

import { type Tool, tool } from "./shared.ts";

/** Research documents: one per question, with a status, links, and revisions. */
export function researchTools(research: ResearchStore): Tool[] {
  const brief = (d: ReturnType<ResearchStore["list"]>[number]) => ({
    name: d.name,
    question: d.question,
    project: d.project,
    status: d.status,
    ...(d.superseded_by ? { superseded_by: d.superseded_by } : {}),
    links: d.links,
    revisions: d.revisions,
    updated_at: new Date(d.updated_at).toISOString(),
  });
  return [
    tool(
      "list_research",
      "Research documents, open questions first, then the most recently answered. Filter by status or project, or search the question and current text.",
      z.object({
        status: ResearchStatus.optional(),
        project: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ status, project, query, limit }) =>
        research.list({ status, project, q: query, limit }).map(brief),
    ),
    tool(
      "get_research",
      "One research document by name: its question, status, links, the current revision's text, and the list of revisions. Pass `revision` to read an earlier one.",
      z.object({ name: z.string(), revision: z.number().int().positive().optional() }),
      async ({ name, revision }) => {
        const d = research.get(name);
        if (!d) throw new Error(`no research ${name}`);
        const all = research.revisions(name);
        const shown = revision ? all.find((v) => v.n === revision) : all.at(-1);
        if (revision && !shown) throw new Error(`research ${name} has no revision ${revision}`);
        return {
          ...brief(d),
          revision: shown?.n ?? null,
          text: shown?.text ?? "",
          history: all.map((v) => ({
            n: v.n,
            prompt: v.prompt,
            job_id: v.job_id,
            created_at: new Date(v.created_at).toISOString(),
          })),
          file: research.filePath(name),
        };
      },
    ),
    tool(
      "set_research_status",
      "Reopen a research document (open), mark it answered, or mark it superseded by another document. A new revision already sets answered. No confirmation needed.",
      z.object({
        name: z.string(),
        status: ResearchStatus,
        superseded_by: z
          .string()
          .optional()
          .describe("Required for superseded: the replacing document's name."),
      }),
      async ({ name, status, superseded_by }) =>
        brief(research.setStatus(name, status, superseded_by ?? "")),
    ),
    tool(
      "link_research",
      "Add issues or pull requests to a research document's links, as owner/name#N or GitHub URLs. References in a revision's text are linked on their own. No confirmation needed.",
      z.object({ name: z.string(), links: z.array(z.string()).min(1) }),
      async ({ name, links }) => brief(research.link(name, links)),
    ),
  ];
}

/**
 * Starting research. A write-up or a read within the default budget is queued at once, like
 * a note; a prototype or a bigger budget only records a proposal, confirmed in the chat.
 */
export function startResearchTool(
  research: ResearchStore,
  jobs: JobStore,
  actions: ActionStore,
  onProposal: (id: string) => void,
): Tool {
  return tool(
    "start_research",
    `Start a research job: a new question, a follow_up on a research document by name, or a name alone to run its question again. The write-up becomes the document's next revision when the job finishes. Modes: write-up (a subagent, from what fio knows; the default), read (an agent reads a repo, no edits), prototype (an agent tries things in a scratch worktree). write-up and read within the default budget (${DEFAULT_RESEARCH_BUDGET.minutes} minutes, ${DEFAULT_RESEARCH_BUDGET.tokens} tokens) start at once; a prototype or a bigger budget proposes a card, and nothing runs until the person confirms it. A research job never pushes or writes to GitHub. sprites is refused for now.`,
    StartResearch,
    async (input) => {
      if (input.sprites) throw new Error("research jobs cannot create Sprites yet");
      const why = needsConfirmation(input);
      if (!why) {
        const { job, document } = startResearch({ research, jobs }, input);
        return {
          job: job.id,
          kind: job.kind,
          research: document.name,
          mode: input.mode,
          status: job.status,
        };
      }
      // Check now what confirming would check, so a card is never proposed that cannot run.
      if (input.question && input.name && research.get(input.name))
        throw new Error(`research ${input.name} exists; ask a follow_up on it instead`);
      if (!input.question && !research.get(input.name ?? ""))
        throw new Error(`no research ${input.name}`);
      const active = input.name ? activeResearchJob(jobs, input.name) : undefined;
      if (active)
        throw new Error(
          `job ${active.id.slice(0, 8)} is already ${active.status} on ${input.name}`,
        );
      const a = actions.propose("start_research", input, `${describeResearch(input)} (${why})`);
      onProposal(a.id);
      return {
        proposed: a.id,
        status: "awaiting confirmation",
        why,
        note: "Nothing runs until the person confirms the card in the chat. Say in your text what you proposed and why.",
      };
    },
  );
}
