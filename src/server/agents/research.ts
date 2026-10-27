import type { Job, JobInput } from "../../shared/jobs.ts";
import {
  overBudget,
  RESEARCH_FILE,
  type ResearchBudget,
  type ResearchDocument,
  type ResearchMode,
  type ResearchRevision,
  researchBudget,
  type StartResearch,
} from "../../shared/research.ts";
import {
  chooseHarness,
  HARNESS_CREDENTIAL,
  HARNESSES,
  type Harness,
  monthStart,
} from "../harness.ts";
import type { JobStore } from "../jobs.ts";
import { PROFILES } from "../profiles.ts";
import { type ResearchStore, researchLinks } from "../research.ts";

/**
 * The research job: a question or a follow-up on a research document, run on kinds workers
 * already have, whose write-up becomes the document's next revision. See docs/research.md.
 */

/** Why a request needs the person's confirmation before it runs, or null when it does not. */
export function needsConfirmation(r: StartResearch): string | null {
  if (r.mode === "prototype") return "a prototype runs commands and edits in a checkout";
  if (overBudget(r.budget)) return "the budget is above the default";
  return null;
}

/** One line for a card or a note: what will run, where, and with what budget. */
export function describeResearch(r: StartResearch): string {
  const b = researchBudget(r.budget);
  const what = r.follow_up
    ? `Follow up on ${r.name}`
    : r.question
      ? r.question
      : `Re-run ${r.name}`;
  return [
    `Research (${r.mode}${r.repo ? ` in ${r.repo}` : ""}${r.harness ? ` on ${r.harness}` : ""}): ${what}`,
    `budget ${b.minutes} min, ${b.tokens} tokens`,
    r.sprites ? "may create Sprites" : "no Sprites",
  ].join("; ");
}

/** The prompt a research job runs with: the question, the current text, the mode's rules, the format. */
export function researchPrompt(o: {
  document: ResearchDocument;
  current?: ResearchRevision;
  follow_up?: string;
  mode: ResearchMode;
  repo?: string;
  budget?: ResearchBudget;
}): string {
  const b = researchBudget(o.budget);
  const out = [
    "This is a research job for fio: look into the question below and write up what you find.",
    "Do not commit, push, open pull requests, or write to GitHub; a finding worth acting on goes in Recommendation.",
    "",
    `Question: ${o.document.question}`,
  ];
  if (o.current) {
    out.push(
      "",
      `The current write-up (revision ${o.current.n}) follows. ${
        o.follow_up
          ? "Answer the follow-up and return the whole write-up revised, not only the new part."
          : "Check it, then return the whole write-up revised."
      }`,
      "",
      "<current>",
      o.current.text.trim(),
      "</current>",
    );
  }
  if (o.follow_up) out.push("", `Follow-up: ${o.follow_up}`);
  out.push("", ...MODE_RULES[o.mode](o.repo ?? ""));
  out.push(
    "",
    "Write the write-up as Markdown with these sections, in this order, leaving out any with nothing to say:",
    "## Answer (first, and it stands alone), ## Evidence (what was read, run, or measured, with commands and numbers),",
    "## Recommendation, ## Open questions (what a follow-up would pick up), ## Sources (links and file paths).",
    "No title heading above them; the document carries the question. No em dashes.",
    "",
    `Budget: ${b.minutes} minutes of wall time, when the job is stopped, and about ${b.tokens} tokens. Leave time to write up what you have.`,
    "In the report, done is the answer in a sentence or two; questions for the person go in attention.",
  );
  return out.join("\n");
}

const MODE_RULES: Record<ResearchMode, (repo: string) => string[]> = {
  "write-up": () => [
    "Work from what you know and what is given here. Put the write-up in the document field of the report.",
  ],
  read: (repo) => [
    `Read the code and docs in this checkout of ${repo} to answer. Run read-only commands as needed; do not edit any file except ${RESEARCH_FILE}.`,
    `Write the write-up to ${RESEARCH_FILE} at the root of this checkout before you finish.`,
  ],
  prototype: (repo) => [
    `You may try things in this checkout of ${repo}: edit files and run commands and checks. Nothing here is kept except ${RESEARCH_FILE}, so put what you tried and what happened under Evidence, with the commands.`,
    `Write the write-up to ${RESEARCH_FILE} at the root of this checkout before you finish.`,
  ],
};

/** A queued or running job already working on a document. */
export function activeResearchJob(jobs: JobStore, name: string): Job | undefined {
  return [
    ...jobs.list({ status: "running", limit: 200 }),
    ...jobs.list({ status: "queued", limit: 200 }),
  ].find((j) => j.input.research === name);
}

/**
 * Start a research job. A new question creates its document (open until the first revision);
 * a follow-up or a re-run uses the document's current revision. Callers decide confirmation
 * first; this only refuses what may never run yet.
 */
export function startResearch(
  deps: { research: ResearchStore; jobs: JobStore },
  r: StartResearch,
  now = Date.now(),
): { job: Job; document: ResearchDocument } {
  if (r.sprites) throw new Error("research jobs cannot create Sprites yet");
  let document: ResearchDocument | undefined;
  if (r.question) {
    if (r.name && deps.research.get(r.name))
      throw new Error(`research ${r.name} exists; ask a follow_up on it instead`);
  } else {
    document = deps.research.get(r.name ?? "");
    if (!document) throw new Error(`no research ${r.name}`);
    const active = activeResearchJob(deps.jobs, document.name);
    if (active)
      throw new Error(
        `job ${active.id.slice(0, 8)} is already ${active.status} on ${document.name}`,
      );
  }
  document ??= deps.research.create(
    { name: r.name, question: r.question ?? "", project: r.project ?? r.repo ?? "" },
    now,
  );
  const job = deps.jobs.enqueue(
    researchJob(deps.jobs, document, r, deps.research.current(document.name)),
    now,
  );
  return { job, document };
}

function researchJob(
  jobs: JobStore,
  document: ResearchDocument,
  r: StartResearch,
  current: ResearchRevision | undefined,
): JobInput {
  const budget = researchBudget(r.budget);
  const prompt = researchPrompt({
    document,
    current,
    follow_up: r.follow_up,
    mode: r.mode,
    repo: r.repo,
    budget,
  });
  const profile = { ...PROFILES.research, ...r.profile };
  const input = {
    research: document.name,
    mode: r.mode,
    prompt,
    ...(r.follow_up ? { follow_up: r.follow_up } : {}),
    budget,
    profile,
  };
  const project = document.project || r.repo || "research";
  if (r.mode === "write-up") return { project, kind: "subagent", input, needs: {}, harness: null };
  const live = jobs.availableHarnesses() as Harness[];
  const harness: Harness =
    r.harness ??
    chooseHarness(live.length ? live : [...HARNESSES], jobs.harnessUsage(monthStart())) ??
    "claude-code";
  return {
    project,
    kind: harness,
    input: { ...input, repo: r.repo },
    needs: { repos: [r.repo ?? ""], credentials: [HARNESS_CREDENTIAL[harness]] },
    harness,
  };
}

/**
 * A finished research job with a write-up adds it as the document's next revision, and the
 * job's pull requests join the links. Without a write-up the document is left as it was.
 * Returns the revision added, or null.
 */
export function addResearchRevision(
  research: ResearchStore,
  job: Pick<Job, "id" | "status" | "input" | "result">,
  now = Date.now(),
): { name: string; revision: number } | null {
  const name = typeof job.input.research === "string" ? job.input.research : "";
  const text = job.result?.document?.trim();
  if (!name || job.status !== "done" || !text) return null;
  if (research.revisions(name).some((v) => v.job_id === job.id)) return null;
  const doc = research.get(name);
  const followUp = typeof job.input.follow_up === "string" ? job.input.follow_up : "";
  const question = doc?.question ?? name;
  const { revision } = research.write(
    { name, question, project: doc?.project, text, prompt: followUp || question, job_id: job.id },
    now,
  );
  const prs = (job.result?.artifacts.prs ?? []).flatMap((p) => researchLinks(p));
  if (prs.length) research.link(name, prs, now);
  return { name, revision };
}
