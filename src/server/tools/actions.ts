import { z } from "zod";
import type { Action, ActionStore } from "../actions.ts";
import { writeNote } from "../writes.ts";

import { type Tool, tool } from "./shared.ts";

/**
 * Acting on a pending write card from the chat, for "yes, file it". `confirm` is the same path
 * the card's button takes. A card proposed in this turn is not confirmed in it: the person
 * answers in a later message.
 */
export function actionTools(
  actions: ActionStore,
  confirm: (id: string) => Promise<Action | undefined>,
  proposedThisTurn: ReadonlySet<string>,
): Tool[] {
  const pending = (id: string) => {
    const a = actions.find(id);
    if (!a) throw new Error(`no action ${id}`);
    if (a.status !== "proposed") throw new Error(`${a.id} is already ${a.status}: ${a.summary}`);
    return a;
  };
  const view = (a: Action | undefined) =>
    a && {
      id: a.id,
      kind: a.kind,
      summary: a.summary,
      status: a.status,
      result: a.result,
      error: a.error,
    };
  return [
    tool(
      "confirm_action",
      "Confirm a pending write card by id (a prefix is enough), the same as its Confirm button. Only when the person has said yes to that card in their message; never for a card proposed in this reply.",
      z.object({ id: z.string().min(1) }),
      async ({ id }) => {
        const a = pending(id);
        if (proposedThisTurn.has(a.id))
          throw new Error(
            `${a.id} was proposed in this reply; the person confirms it in a later message`,
          );
        const done = await confirm(a.id);
        return done && { ...view(done), note: writeNote(done) };
      },
    ),
    tool(
      "dismiss_action",
      "Dismiss a pending write card by id (a prefix is enough), the same as its Dismiss button. Nothing is written.",
      z.object({ id: z.string().min(1) }),
      async ({ id }) => view(actions.dismiss(pending(id).id)),
    ),
  ];
}
