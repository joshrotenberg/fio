import { RefreshCw } from "lucide-react";
import type { Changes } from "../../shared/changes.ts";
import type { Outputs } from "../../shared/outputs.ts";
import type { Dashboard, Status } from "../../shared/schema.ts";
import type { JobsView, WatchView } from "../lib/api.ts";
import { ChangesPanel } from "./ChangesPanel.tsx";
import { JobsPanel } from "./JobsPanel.tsx";
import { OutputsPanel } from "./OutputsPanel.tsx";
import { Muted, Panel } from "./Panel.tsx";
import { RecordsPanel } from "./RecordsPanel.tsx";
import { Repos } from "./ReposPanel.tsx";
import { WatchPanel } from "./WatchPanel.tsx";

/** Repository activity and worker results, modeled on the Claude Code sidebar. */
export function ActivityPanels({
  status,
  dashboard,
  changes,
  outputs,
  jobs,
  watch,
  onRefresh,
  refreshing,
}: {
  status: Status | null;
  dashboard: Dashboard | null;
  changes: Changes | null;
  outputs?: Outputs | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  return (
    <>
      <Panel
        title="Repos"
        action={
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh repos"
            className="rounded p-1 text-muted hover:text-ink"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
          </button>
        }
      >
        {dashboard ? <Repos dashboard={dashboard} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Records">
        {status ? <RecordsPanel total={status.records} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Outputs">
        {outputs ? <OutputsPanel view={outputs} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel
        title="Changes"
        action={
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh changes"
            className="rounded p-1 text-muted hover:text-ink"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
          </button>
        }
      >
        {changes ? <ChangesPanel view={changes} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Watch">
        {watch ? <WatchPanel view={watch} onChange={onRefresh} /> : <Muted>Loading</Muted>}
      </Panel>
      <Panel title="Jobs">
        {jobs ? (
          <JobsPanel
            jobs={jobs.jobs}
            workers={jobs.workers}
            usage={jobs.usage}
            sprites={jobs.sprites}
          />
        ) : (
          <Muted>Loading</Muted>
        )}
      </Panel>
    </>
  );
}

export { formatTokens, relativeTime } from "../lib/format.ts";
export { ChangesPanel } from "./ChangesPanel.tsx";
export { ConnectorsPanel } from "./ConnectorsPanel.tsx";
export { commitUrl, EnvironmentPanels } from "./EnvironmentPanels.tsx";
export { OutputsPanel } from "./OutputsPanel.tsx";
export { Panel } from "./Panel.tsx";
export { Repos } from "./ReposPanel.tsx";
