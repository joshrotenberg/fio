import type { Action } from "../actions.ts";
import type { gatherSelf } from "../selfreview.ts";

/** An item with the tags of its key `source:id`, as the panels show it. */
export type Tagged = <T extends { id: string }>(source: string, item: T) => T & { tags: string[] };

/** Confirm a proposed write and note the outcome in the conversation unless `note` is false. */
export type ConfirmAction = (id: string, note?: boolean) => Promise<Action | undefined>;

/** What fio knows about itself, for the capo's prompt and the self review. */
export type SelfView = () => ReturnType<typeof gatherSelf>;
