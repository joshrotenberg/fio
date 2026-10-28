import { GitMerge } from "lucide-react";
import type { Dashboard, ItemContext } from "../../../shared/schema.ts";
import type { WatchView } from "../../lib/api.ts";
import { pullContext } from "../../lib/discussion.ts";
import { ReleaseDetails } from "../ReleaseDetails.tsx";
import { Item, Muted, Section } from "./ui.tsx";

/** Open release PRs by repo, each with what its release check found. */
export function Releases({
  dashboard,
  watch,
  shown,
  onDiscuss,
}: {
  dashboard: Dashboard | null;
  watch: WatchView | null;
  shown: (repo: string) => boolean;
  onDiscuss: (context: ItemContext) => void;
}) {
  return (
    <Section title="Releases">
      {(dashboard?.repos ?? [])
        .filter((r) => shown(`${r.owner}/${r.name}`) && r.pulls.some((p) => p.release))
        .map((r) => (
          <div key={`${r.owner}/${r.name}`} className="space-y-2">
            <h3 className="text-sm font-medium">
              {r.owner}/{r.name}
            </h3>
            {r.pulls
              .filter((p) => p.release)
              .map((p) => (
                <Item
                  key={p.number}
                  repo={`${r.owner}/${r.name}`}
                  tags={p.tags}
                  icon={<GitMerge size={14} />}
                  title={
                    <a href={p.url} target="_blank" rel="noreferrer" className="hover:underline">
                      #{p.number} {p.title}
                    </a>
                  }
                  detail={`checks ${p.checks}, ${p.mergeable}`}
                  onDiscuss={() => onDiscuss(pullContext(`${r.owner}/${r.name}`, p))}
                >
                  {p.release && (
                    <ReleaseDetails
                      release={p.release}
                      repo={`${r.owner}/${r.name}`}
                      check={
                        watch?.work.find(
                          (w) => w.repo === `${r.owner}/${r.name}` && w.number === p.number,
                        )?.release_check
                      }
                    />
                  )}
                </Item>
              ))}
          </div>
        ))}
      {dashboard &&
        !dashboard.repos.some(
          (r) => shown(`${r.owner}/${r.name}`) && r.pulls.some((p) => p.release),
        ) && <Muted>No pending releases.</Muted>}
    </Section>
  );
}
