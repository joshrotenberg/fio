import { z } from "zod";
import type { Pause } from "../pause.ts";

import { type Tool, tool } from "./shared.ts";

/**
 * The global pause from the chat: "pause fio for two hours". Pausing and resuming are
 * reversible and stop no running job, so they act at once rather than proposing a card.
 */
export function pauseTools(pause: Pause): Tool[] {
  return [
    tool(
      "pause_fio",
      "Pause all of fio's automatic work: watch passes stop queuing jobs and workers stop claiming; running jobs finish, the chat keeps working, and confirmed writes still run. Optionally for a number of hours, after which it resumes on its own, and with a reason the dashboard shows.",
      z.object({
        hours: z
          .number()
          .positive()
          .max(168)
          .optional()
          .describe("Resume on its own after this many hours; omit to pause until resumed."),
        reason: z.string().max(200).optional(),
      }),
      async ({ hours, reason }) =>
        pause.pause({
          until: hours ? Date.now() + hours * 3_600_000 : null,
          reason: reason ?? "",
          by: "capo",
        }),
    ),
    tool(
      "resume_fio",
      "Resume fio's automatic work after a pause: watch passes and claims start again at once.",
      z.object({}),
      async () => pause.resume("capo"),
    ),
  ];
}
