import { z } from "zod";
import { SETTING_SPECS } from "../../shared/settings.ts";
import type { RepoSettingsStore } from "../settings.ts";
import { Repo, type Tool, tool } from "./shared.ts";

export function settingChoices(key: string): string {
  const spec = SETTING_SPECS.find((s) => s.key === key);
  return spec?.choices ? spec.choices.map((c) => c.value).join(", ") : "a whole number of lines";
}

/** A repo's rules as the watch loop applies them, read freely. */
export function settingsTools(
  settings: RepoSettingsStore,
  privateOf: (repo: string) => Promise<boolean>,
): Tool[] {
  return [
    tool(
      "get_repo_settings",
      "A repo's rules for the watch loop: for each step act (fio does it), ask (a card in Needs you), or off (never proposed), plus merge method, branch deletion, harness, and the large diff threshold. Shows the current value, the default, and the choices. Contributor work, CI and deploy changes, fio's own rules, failed attempts, and releases always ask.",
      z.object({ repo: Repo }),
      async ({ repo }) => {
        const view = settings.view(repo, await privateOf(repo));
        return {
          repo: view.repo,
          private: view.private,
          settings: SETTING_SPECS.map((s) => ({
            key: s.key,
            label: s.label,
            value: view.settings[s.key],
            default: view.defaults[s.key],
            choices: s.choices?.map((c) => c.value) ?? "lines",
          })),
        };
      },
    ),
  ];
}
