import { lazy, Suspense, useCallback, useContext, useEffect, useState } from "react";
import type { Changes } from "../../shared/changes.ts";
import type { Outputs } from "../../shared/outputs.ts";
import type { Dashboard, ItemContext, Status } from "../../shared/schema.ts";
import type { TagView } from "../../shared/tags.ts";
import { type ActionView, AuthError, api, type JobsView, type WatchView } from "../lib/api.ts";
import { type Filter, FilterBar, useStored } from "./home/filters.tsx";
import { HealthLine } from "./home/HealthLine.tsx";
import { InFlight } from "./home/InFlight.tsx";
import { Lately } from "./home/Lately.tsx";
import { buildNeeds, NeedsYou, needCards, needCounts } from "./home/NeedsYou.tsx";
import { Releases } from "./home/Releases.tsx";
import { Details, Muted, Section } from "./home/ui.tsx";
import { ActivityPanels, EnvironmentPanels, Repos } from "./Panels.tsx";
import { PauseBanner } from "./PauseControl.tsx";
import { seedRefs } from "./Refs.tsx";
import { Research } from "./Research.tsx";
import { TagFilter, TagNavigation, TagResults } from "./Tags.tsx";

const WorkersPanel = lazy(() =>
  import("./WorkersPanel.tsx").then((m) => ({ default: m.WorkersPanel })),
);

/**
 * The home screen: what needs the person, what is moving, the repos, what changed lately,
 * and the details underneath. fio does most of the work; this is where you watch it and
 * step in. A filter bar narrows everything to one repo or one kind of item, and every row
 * that mixes repos carries the repo's tag.
 */
export function Home({
  status,
  dashboard,
  changes,
  outputs,
  jobs,
  watch,
  actions,
  lastVisit,
  onChange,
  onRefresh,
  refreshing,
  onDiscuss,
}: {
  status: Status | null;
  dashboard: Dashboard | null;
  changes: Changes | null;
  outputs?: Outputs | null;
  jobs: JobsView | null;
  watch: WatchView | null;
  actions: ActionView[];
  lastVisit: number;
  onChange: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** Open the chat and start a turn with this item snapshot. */
  onDiscuss: (context: ItemContext) => void;
}) {
  const [workersOpen, setWorkersOpen] = useState(false);
  const closeWorkers = useCallback(() => setWorkersOpen(false), []);
  const [filter, setFilter] = useStored<Filter>("fio.filter", {
    repo: "all",
    kind: "all",
    sort: "newest",
  });
  const parentTags = useContext(TagNavigation);
  const [localTags, setLocalTags] = useState<string[]>([]);
  const selected = parentTags?.selected ?? localTags;
  const select = parentTags?.select ?? setLocalTags;
  const [tagView, setTagView] = useState<TagView | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);
  const [expand, setExpand] = useState(0);
  const [tagKind, setTagKind] = useState("all");
  const selection = JSON.stringify(selected);
  useEffect(() => {
    let active = true;
    setTagView(null);
    setTagError(null);
    setTagKind("all");
    const load = () =>
      api
        .tags(JSON.parse(selection) as string[], expand)
        .then((view) => {
          if (active) {
            setTagView(view);
            setTagError(null);
          }
        })
        .catch((e) => {
          if (e instanceof AuthError) throw e;
          if (active) setTagError(e instanceof Error ? e.message : String(e));
        });
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [selection, expand]);
  const repos = (dashboard?.repos ?? []).map((r) => `${r.owner}/${r.name}`);
  seedRefs(dashboard);
  const cards = needCards(buildNeeds(jobs, watch, actions));
  const shown = (repo: string) => filter.repo === "all" || repo === filter.repo;
  return (
    <TagNavigation value={{ selected, select }}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-4">
        <PauseBanner pause={status?.pause} onChange={onChange} />
        <HealthLine
          status={status}
          actions={actions}
          onFilter={(kind) => setFilter({ ...filter, kind })}
          jobs={jobs}
          watch={watch}
          onWorkers={() => setWorkersOpen(true)}
          workersOpen={workersOpen}
        />
        {workersOpen && (
          <Suspense fallback={<Muted>Loading workers</Muted>}>
            <WorkersPanel onClose={closeWorkers} />
          </Suspense>
        )}
        <FilterBar
          repos={repos}
          filter={filter}
          counts={needCounts(cards, filter.repo)}
          onChange={setFilter}
          tagKinds={
            selected.length
              ? [...new Set((tagView?.items ?? []).map((item) => item.kind))].sort()
              : undefined
          }
          tagKind={tagKind}
          onTagKind={setTagKind}
        />
        <TagFilter view={tagView} selected={selected} select={select} />
        {selected.length ? (
          <TagResults
            view={tagView}
            expand={expand}
            onExpand={setExpand}
            error={tagError}
            items={(tagView?.items ?? []).filter(
              (item) => shown(item.project) && (tagKind === "all" || item.kind === tagKind),
            )}
          />
        ) : (
          <>
            <NeedsYou cards={cards} filter={filter} onChange={onChange} onDiscuss={onDiscuss} />
            {(filter.kind === "all" || filter.kind === "flight") && (
              <InFlight
                dashboard={dashboard}
                jobs={jobs}
                watch={watch}
                shown={shown}
                onDiscuss={onDiscuss}
              />
            )}
            {(filter.kind === "all" || filter.kind === "releases") && (
              <Releases dashboard={dashboard} watch={watch} shown={shown} onDiscuss={onDiscuss} />
            )}
            {filter.kind === "all" && (
              <Section title="Repos">
                {dashboard ? (
                  <Repos
                    onDiscuss={onDiscuss}
                    dashboard={{
                      ...dashboard,
                      repos: dashboard.repos.filter((r) => shown(`${r.owner}/${r.name}`)),
                    }}
                  />
                ) : (
                  <Muted>Loading</Muted>
                )}
              </Section>
            )}
            {(filter.kind === "all" || filter.kind === "lately") && (
              <Lately
                jobs={jobs}
                actions={actions}
                since={lastVisit}
                shown={shown}
                sort={filter.sort}
                onDiscuss={onDiscuss}
              />
            )}
            {(filter.kind === "all" || filter.kind === "research") && (
              <Research
                jobs={jobs}
                repos={repos}
                project={filter.repo === "all" ? undefined : filter.repo}
              />
            )}
            {filter.kind === "all" && (
              <Details>
                <EnvironmentPanels status={status} />
                <ActivityPanels
                  status={status}
                  dashboard={dashboard}
                  changes={changes}
                  outputs={outputs ?? null}
                  jobs={jobs}
                  watch={watch}
                  onRefresh={onRefresh}
                  refreshing={refreshing}
                />
              </Details>
            )}
          </>
        )}
      </div>
    </TagNavigation>
  );
}
