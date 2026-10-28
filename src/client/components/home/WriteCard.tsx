import { AlertTriangle, CircleDot } from "lucide-react";
import type { ItemContext } from "../../../shared/schema.ts";
import { type ActionView, api } from "../../lib/api.ts";
import { actionContext } from "../../lib/discussion.ts";
import { errorMessage, transient } from "../../lib/failures.ts";
import { proposalBody } from "../Chat.tsx";
import { relativeTime } from "../Panels.tsx";
import { times, writeNoun } from "./failures.ts";
import { Button, Item, Lead, shortSummary } from "./ui.tsx";

/** A write waiting for confirmation, or one that failed when it ran, with what it would say. */
export function WriteCard({
  action: a,
  busy = false,
  error,
  run = async () => {},
  onDiscuss,
  failures = 1,
  failedIds,
  history,
}: {
  action: ActionView;
  onDiscuss?: (context: ItemContext) => void;
  /** How many times this write failed on the same target since it last went through. */
  failures?: number;
  /** Every failed attempt of this write, so Dismiss sets them all aside. */
  failedIds?: string[];
  /** Earlier failures on the same target, shown under the card. */
  history?: History[];
  busy?: boolean;
  /** Why the last confirm or dismiss request did not go through; the buttons stay for a retry. */
  error?: string;
  run?: (key: string, f: () => Promise<unknown>) => Promise<void>;
}) {
  const repo = String(a.input.repo ?? "fio");
  const failed = a.status === "failed";
  const body = proposalBody(a.input);
  const ids = failedIds?.length ? failedIds : [a.id];
  return (
    <Item
      repo={repo}
      tags={a.tags}
      onDiscuss={onDiscuss ? () => onDiscuss(withHistory(actionContext(a), history)) : undefined}
      icon={
        failed ? (
          <AlertTriangle size={14} className="text-bad" />
        ) : (
          <CircleDot size={14} className="text-brand" />
        )
      }
      title={<Lead text={shortSummary(a.summary)} repo={repo} />}
      detail={
        failed
          ? `${writeNoun(a.kind)} failed${times(failures)} ${relativeTime(a.resolved_at ?? a.created_at)}: ${errorMessage(a.error)}`
          : `write waiting for confirmation, ${relativeTime(a.created_at)}`
      }
      history={history?.map((h) => h.line)}
    >
      {body && !failed && (
        <p className="basis-full whitespace-pre-wrap text-xs text-muted">{body}</p>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs text-bad">
          Request failed: {error}
        </p>
      )}
      {failed ? (
        <>
          {transient(a.error) && (
            <Button
              primary
              disabled={busy}
              onClick={() =>
                void run(a.id, async () => {
                  await api.action(a.id, "retry");
                  for (const id of ids) if (id !== a.id) await api.action(id, "dismiss");
                })
              }
            >
              Try again
            </Button>
          )}
          <Button
            disabled={busy}
            end
            onClick={() =>
              void run(a.id, async () => {
                for (const id of ids) await api.action(id, "dismiss");
              })
            }
          >
            Dismiss
          </Button>
        </>
      ) : (
        <>
          <Button
            primary
            disabled={busy}
            onClick={() => void run(a.id, () => api.action(a.id, "confirm"))}
          >
            Confirm
          </Button>
          <Button
            disabled={busy}
            end
            onClick={() => void run(a.id, () => api.action(a.id, "dismiss"))}
          >
            Dismiss
          </Button>
        </>
      )}
    </Item>
  );
}

/** A failure on the same target as a card: the line it shows, and the full text for the chat. */
export type History = { line: string; context: string };

/** An item's chat context with the failures on its card, so the capo sees all of it. */
export function withHistory(c: ItemContext, history: History[] = []): ItemContext {
  if (!history.length) return c;
  const text = `${c.text}\n\nAlso on this card:\n${history.map((h) => h.context).join("\n\n")}`;
  return { ...c, text: text.length > 12000 ? `${text.slice(0, 11997)}...` : text };
}
