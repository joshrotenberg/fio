import type { ReactNode } from "react";
import type { Build, Status } from "../../shared/schema.ts";
import { formatTokens, relativeTime } from "../lib/format.ts";
import { ConnectorsPanel } from "./ConnectorsPanel.tsx";
import { Muted, Panel, Rows } from "./Panel.tsx";

/** Facts about the running environment and conversation. */
export function EnvironmentPanels({ status }: { status: Status | null }) {
  return (
    <>
      <Panel title="Environment">
        {status ? (
          <Rows
            rows={[
              ["Capo", `${status.capo.provider} / ${status.capo.model}`],
              ["Tools", status.capo.tools ? "GitHub, read-only" : "none on this transport"],
              [
                "GitHub",
                status.github.login ?? (status.github.configured ? "token set" : "not configured"),
              ],
              ["Repos", String(status.repos.length)],
              ...buildRows(status.build),
            ]}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
      <Panel title="Connectors">
        {status ? <ConnectorsPanel status={status} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Context">
        {status ? (
          <Rows
            rows={[
              ["Messages", String(status.messages)],
              ["Tokens", `about ${formatTokens(status.context_tokens)}`],
              ["Budget", `${formatTokens(status.context_budget)} per turn`],
              [
                "Summarized",
                status.summarized ? `up to message ${status.summarized}` : "nothing yet",
              ],
              ["Records", String(status.records)],
              [
                "Providers",
                status.providers
                  .filter((p) => p.configured)
                  .map((p) => p.id)
                  .join(", "),
              ],
            ]}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
    </>
  );
}

export function commitUrl(b: Pick<Build, "repo">, sha: string): string {
  return `https://github.com/${b.repo}/commit/${sha}`;
}

/** The commit the capo runs, when it was deployed and started, and whether main moved past it. */
function buildRows(b: Build | null): [string, ReactNode][] {
  if (!b) return [];
  const link = (href: string, text: string) => (
    <a href={href} target="_blank" rel="noreferrer" className="hover:underline">
      {text}
    </a>
  );
  const deployed =
    b.source === "deploy" && b.deployed_at ? (
      <>
        {relativeTime(b.deployed_at)}
        {b.pr ? (
          <>
            {" from "}
            {link(`https://github.com/${b.repo}/pull/${b.pr}`, `#${b.pr}`)}
          </>
        ) : null}
      </>
    ) : b.source === "checkout" ? (
      "run from a checkout"
    ) : (
      "unknown"
    );
  const behind =
    b.behind === null ? (
      "unknown"
    ) : b.behind === 0 ? (
      "up to date"
    ) : (
      <span className="text-wait">
        {b.behind} commit{b.behind === 1 ? "" : "s"} ahead
      </span>
    );
  return [
    ["Commit", b.commit ? link(commitUrl(b, b.commit), b.commit.slice(0, 7)) : "unknown"],
    ["Deployed", deployed],
    ["Started", relativeTime(b.started_at)],
    [b.branch, behind],
  ];
}
