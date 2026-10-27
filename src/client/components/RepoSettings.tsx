import { useEffect, useRef, useState } from "react";
import {
  type RepoSettingsView,
  SETTING_SPECS,
  type SettingKey,
  type SettingSpec,
} from "../../shared/settings.ts";
import { api } from "../lib/api.ts";

/**
 * One repo's rules for the watch loop: a row per setting, the default marked, saved at once.
 * The next watch tick applies a change. The fixed rules are listed because they ask whatever
 * these say.
 */
export function RepoSettings({ repo, onClose }: { repo: string; onClose: () => void }) {
  const [view, setView] = useState<RepoSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    api.repoSettings(repo).then(setView, (e: unknown) => setError(String(e)));
  }, [repo]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      previous?.focus();
    };
  }, [onClose]);

  const save = async (run: () => Promise<RepoSettingsView>) => {
    setBusy(true);
    setError(null);
    try {
      setView(await run());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const set = (key: SettingKey, value: string | number | null) =>
    void save(() => api.setRepoSetting(repo, key, value));

  return (
    <>
      <button
        type="button"
        aria-label="Close settings backdrop"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 z-30 bg-black/40"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={`${repo} settings`}
        className="fixed inset-x-0 bottom-0 z-40 max-h-[85dvh] overflow-y-auto rounded-t-2xl border border-line bg-paper p-4 pb-[calc(env(safe-area-inset-bottom)+16px)] md:inset-x-auto md:top-16 md:bottom-auto md:left-1/2 md:w-[32rem] md:-translate-x-1/2 md:rounded-xl md:pb-4"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="truncate font-semibold">{repo} settings</h2>
          <button
            ref={close}
            type="button"
            onClick={onClose}
            className="shrink-0 rounded border border-line px-2 py-1 text-xs"
          >
            Close settings
          </button>
        </div>
        {error && (
          <p role="alert" className="mb-2 text-sm text-bad">
            {error}
          </p>
        )}
        {!view && !error && <p className="text-sm text-muted">Loading settings</p>}
        {view && (
          <div className="flex flex-col gap-3 text-xs">
            <p className="text-muted">
              {view.private ? "Private" : "Public"} repo. act: fio does it; ask: a card in Needs
              you; off: never proposed. The next watch tick applies a change.
            </p>
            {SETTING_SPECS.map((spec) => (
              <SettingRow
                key={spec.key}
                spec={spec}
                value={view.settings[spec.key]}
                fallback={view.defaults[spec.key]}
                disabled={busy}
                onChange={(value) => set(spec.key, value)}
              />
            ))}
            <p className="text-muted">
              Always ask, whatever these say: contributor issues and PRs, changes to CI, secrets,
              deploy or install files, changes to fio's own rules, a step that failed before, and
              releases.
            </p>
            <div>
              <button
                type="button"
                disabled={busy || Object.keys(view.overrides).length === 0}
                onClick={() => void save(() => api.resetRepoSettings(repo))}
                className="rounded-full border border-line bg-card px-3 py-1 disabled:opacity-50"
              >
                Reset to defaults
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

function SettingRow({
  spec,
  value,
  fallback,
  disabled,
  onChange,
}: {
  spec: SettingSpec;
  value: string | number;
  fallback: string | number;
  disabled: boolean;
  onChange: (value: string | number) => void;
}) {
  const label = spec.label;
  if (!spec.choices)
    return (
      <NumberRow
        label={label}
        value={Number(value)}
        fallback={Number(fallback)}
        disabled={disabled}
        onChange={onChange}
      />
    );
  return (
    <div className="flex flex-col gap-1">
      <span>{label}</span>
      <fieldset aria-label={label} className="flex flex-wrap gap-1">
        {spec.choices.map((c) => (
          <button
            key={c.value}
            type="button"
            aria-pressed={value === c.value}
            disabled={disabled}
            onClick={() => value !== c.value && onChange(c.value)}
            className={`rounded-full border px-2 py-0.5 disabled:opacity-50 ${
              value === c.value ? "border-accent bg-accent text-white" : "border-line bg-card"
            }`}
          >
            {c.label}
            {c.value === fallback && <span className="opacity-70"> (default)</span>}
          </button>
        ))}
      </fieldset>
    </div>
  );
}

function NumberRow({
  label,
  value,
  fallback,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  fallback: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft);
    if (Number.isInteger(n) && n >= 1 && n !== value) onChange(n);
    else setDraft(String(value));
  };
  return (
    <label className="flex flex-col gap-1">
      <span>
        {label} <span className="text-muted">(default {fallback})</span>
      </span>
      <input
        type="number"
        min={1}
        step={1}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        className="w-28 rounded border border-line bg-card px-2 py-1"
      />
    </label>
  );
}
