import { z } from "zod";
import { modelFor, profileOf } from "../../server/profiles.ts";
import { Providers } from "../../server/providers/index.ts";
import { JobReport } from "../../shared/jobs.ts";
import type { JobKind } from "./types.ts";

const Input = z.object({
  prompt: z.string().min(1),
  system: z.string().optional(),
  /** Provider id from the registry; the capo's default when absent. */
  provider: z.string().optional(),
  /** A research job's document name: the write-up comes back in `document`. */
  research: z.string().optional(),
});

/** A research job's report: the write-up is required, so the model cannot leave it out. */
const ResearchReport = JobReport.extend({
  document: z.string().describe("The write-up, as Markdown."),
});

const SYSTEM =
  "You are a subagent for fio, a development agent. Do the task from the prompt alone and report in the required JSON shape: done, next, blockers, decisions, snippet, attention. Plain prose, no em dashes.";

/** LLM-only work through fio's own provider interface: research, summaries, reviews of text. */
export const subagent: JobKind = {
  name: "subagent",
  async run(raw, ctx) {
    const input = Input.parse(raw);
    const providers = new Providers({ dataDir: ctx.dataDir });
    const base = input.provider ? providers.get(input.provider) : providers.capo();
    if (!base) throw new Error(`provider ${input.provider} is not configured here`);
    const model = modelFor(base.id, profileOf(raw as Record<string, unknown>));
    const provider = model ? providers.withModel(base.id, model) : base;
    ctx.emit({ type: "status", text: `${provider.id}/${provider.model}`, data: {} });
    const req = { system: input.system ?? SYSTEM, prompt: input.prompt, signal: ctx.signal };
    const { data, usage } = input.research
      ? await provider.json(
          { ...req, system: `${req.system} This is research: the write-up goes in document.` },
          ResearchReport,
        )
      : await provider.json(req, JobReport);
    ctx.emit({
      type: "usage",
      text: "",
      data: { provider: provider.id, model: provider.model, ...usage },
    });
    return data;
  },
};
