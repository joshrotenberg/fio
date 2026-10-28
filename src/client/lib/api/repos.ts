import type { Changes } from "../../../shared/changes.ts";
import type { Dashboard } from "../../../shared/schema.ts";
import { req } from "./http.ts";

/** One issue or PR, for the title a reference link shows on hover. */
export type RefInfo = {
  repo: string;
  number: number;
  title: string;
  kind: "pr" | "issue";
  state: string;
  url: string;
};

/** The repos dashboard, issue and PR references, and changes. */
export const reposApi = {
  repos: (refresh = false) => req<Dashboard>(`/api/repos${refresh ? "?refresh=1" : ""}`),
  ref: (repo: string, number: number) =>
    req<RefInfo>(`/api/ref?repo=${encodeURIComponent(repo)}&number=${number}`),
  changes: (refresh = false) => req<Changes>(`/api/changes${refresh ? "?refresh=1" : ""}`),
};
