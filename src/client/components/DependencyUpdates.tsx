import type { WatchView } from "../lib/api.ts";

type Work = WatchView["work"][number];
export type DependencyGroup = { key: string; repo: string; work: Work[]; ready: Work[] };

/** Ordinary public updates share one card; major and unknown updates retain individual confirmation. */
export function dependencyGroups(work: Work[]): DependencyGroup[] {
  const groups = new Map<string, DependencyGroup>();
  for (const w of work) {
    if (!w.dependency) continue;
    const ready =
      w.status === "proposed" &&
      w.action === "merge_pr" &&
      w.rule === "public-repo" &&
      !w.dependency.major &&
      w.dependency.versions.length > 0;
    const status = w.status === "skipped" && w.action === "dependency_status";
    if (!ready && !status) continue;
    const key =
      w.dependency.major || !w.dependency.versions.length
        ? `dependency:${w.repo}#${w.number}`
        : `dependencies:${w.repo}`;
    const group = groups.get(key) ?? { key, repo: w.repo, work: [], ready: [] };
    if (group.work.some((p) => p.number === w.number)) continue;
    group.work.push(w);
    if (ready) group.ready.push(w);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function DependencyUpdates({
  group,
  busy,
  error,
  onMerge,
  onMergeAll,
}: {
  group: DependencyGroup;
  busy: boolean;
  error?: string;
  onMerge: (id: string) => void;
  onMergeAll: () => void;
}) {
  return (
    <div className="rounded-lg border border-brand/40 p-2 text-xs">
      <p className="font-semibold">
        {group.repo.split("/")[1]}: {group.work.length} dependency update
        {group.work.length === 1 ? "" : "s"}, {group.ready.length} ready
      </p>
      <ul className="my-2 space-y-2">
        {group.work.map((w) => (
          <li key={w.id}>
            <a href={w.url} target="_blank" rel="noreferrer" className="hover:underline">
              {w.repo}#{w.number}
            </a>{" "}
            {w.dependency?.versions.length
              ? w.dependency.versions.map((v) => `${v.package}: ${v.from} to ${v.to}`).join(", ")
              : w.title}
            {w.dependency && <span className="text-muted"> by {w.dependency.bot}</span>}
            {group.ready.includes(w) ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => onMerge(w.id)}
                className="ml-2 rounded-full border border-line px-2 py-0.5 disabled:opacity-50"
              >
                Merge
              </button>
            ) : (
              <a
                href={`${w.url}/checks`}
                target="_blank"
                rel="noreferrer"
                className="ml-2 text-muted underline"
              >
                {w.reason}
              </a>
            )}
            {w.error && <p className="text-bad">{w.error}</p>}
          </li>
        ))}
      </ul>
      {group.ready.length > 0 && (
        <button
          type="button"
          disabled={busy}
          onClick={onMergeAll}
          className="rounded-full bg-accent px-2 py-0.5 text-white disabled:opacity-50"
        >
          Merge all
        </button>
      )}
      {error && (
        <p role="alert" className="text-bad">
          Request failed: {error}
        </p>
      )}
    </div>
  );
}
