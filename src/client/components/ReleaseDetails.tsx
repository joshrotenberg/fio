import type { Release } from "../../shared/releases.ts";
import { RefLink } from "./Refs.tsx";

export function ReleaseDetails({
  release,
  repo,
  check,
}: {
  release: Release;
  repo: string;
  check?: string;
}) {
  return (
    <div className="basis-full min-w-0 space-y-1 text-xs">
      {release.versions.length ? (
        release.versions.map((v) => (
          <p key={v.package}>
            {v.package}: {v.from ?? "unknown"} → {v.to}
          </p>
        ))
      ) : (
        <p>Versions not determined</p>
      )}
      <details>
        <summary className="cursor-pointer text-muted">Changelog</summary>
        <p className="whitespace-pre-wrap">{release.changelog || "Changelog not determined"}</p>
      </details>
      <p>
        Ships:{" "}
        {release.ships.length
          ? release.ships.map((n) => (
              <RefLink
                key={n}
                to={{ repo, number: n, url: `https://github.com/${repo}/pull/${n}` }}
                className="mr-1 hover:underline"
              >
                {repo}#{n}
              </RefLink>
            ))
          : "not yet determined"}
      </p>
      <p>
        CI and semver:{" "}
        {release.checks.length
          ? release.checks.map((c) => (
              <a
                key={`${c.name}/${c.url}`}
                href={c.url || undefined}
                target="_blank"
                rel="noreferrer"
                className="mr-1 hover:underline"
              >
                {c.name}: {c.state}
              </a>
            ))
          : "no check runs reported"}
      </p>
      {release.pending.map((p) => (
        <p key={p.number} className="text-wait">
          <RefLink
            to={{ repo, number: p.number, url: `https://github.com/${repo}/pull/${p.number}` }}
            className="hover:underline"
          >
            {repo}#{p.number}
          </RefLink>{" "}
          {p.title} pending; merging first changes this release
          {p.breaking ? " and requires a breaking version bump" : ""}
          {p.versions?.length ? `; requires ${p.versions.join(", ")}` : ""}.
        </p>
      ))}
      {release.error && <p className="text-wait">Release data incomplete: {release.error}</p>}
      {check && <p className="whitespace-pre-wrap text-muted">{check}</p>}
    </div>
  );
}
