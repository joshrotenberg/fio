import { proposalGuidance } from "../../shared/proposals.ts";
import type { WatchView } from "../lib/api.ts";
import { relativeTime } from "./Panels.tsx";

/** Compact decision guidance, with the tick's evidence available without leaving the card. */
export function ProposalDetails({ work }: { work: WatchView["work"][number] }) {
  const context = work.context;
  const guidance = context ?? proposalGuidance(work.action, work.rule, work.reason);
  return (
    <div className="basis-full min-w-0 space-y-1 text-[13px] [overflow-wrap:anywhere] md:text-xs">
      {context && <p>{context.summary}</p>}
      {context?.recommendation && (
        <p className="font-medium text-ink">Recommendation: {context.recommendation.text}</p>
      )}
      <p className="text-muted">{guidance.approve}</p>
      <p className="text-muted">{guidance.dismiss}</p>
      <details className="text-muted">
        <summary className="cursor-pointer">Decision details</summary>
        {context ? (
          <div className="mt-1 space-y-1">
            <p>{context.waiting}</p>
            <p>
              Snapshot {relativeTime(context.observed_at)}.
              {work.action === "merge_pr" &&
                " The head and repo policy are rechecked before merging."}
            </p>
            {context.facts.map((fact) => (
              <p key={fact}>{fact}</p>
            ))}
            {context.related.map((item) => (
              <p key={`${item.ref}:${item.reason}`}>
                Related:{" "}
                <a href={item.url} target="_blank" rel="noreferrer" className="underline">
                  {item.ref}: {item.title}
                </a>
                . {item.reason}
              </p>
            ))}
          </div>
        ) : (
          <p>Target facts have not been recorded yet. They refresh on the next watch tick.</p>
        )}
      </details>
    </div>
  );
}
