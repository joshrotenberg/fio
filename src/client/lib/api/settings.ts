import type { RepoSettingsView, SettingKey } from "../../../shared/settings.ts";
import { json, req } from "./http.ts";

/** Per-repo rules. */
export const settingsApi = {
  repoSettings: (repo: string) => req<RepoSettingsView>(`/api/repos/${repo}/settings`),
  setRepoSetting: (repo: string, key: SettingKey, value: string | number | null) =>
    req<RepoSettingsView>(`/api/repos/${repo}/settings`, json("PUT", { key, value })),
  resetRepoSettings: (repo: string) =>
    req<RepoSettingsView>(`/api/repos/${repo}/settings`, { method: "DELETE" }),
};
