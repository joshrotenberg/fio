import { type CSSProperties, type ReactNode, useState } from "react";
import { ChatAbout } from "../ChatAbout.tsx";
import { Refs } from "../Refs.tsx";
import { TagChips } from "../Tags.tsx";

/** A repo's short name in a color derived from its full name, so mixed lists group by eye. */
export function RepoTag({
  repo,
  bare,
  className = "",
}: {
  repo: string;
  bare?: boolean;
  className?: string;
}) {
  const name = repo.split("/")[1] ?? repo;
  const style = repoColors(repo) as CSSProperties;
  if (bare)
    return (
      <span className="repo-tag-text" style={style}>
        {name}
      </span>
    );
  return (
    <span
      title={repo}
      className={`repo-tag inline-block shrink-0 rounded-md px-1.5 text-xs font-medium leading-5 ${className}`}
      style={style}
    >
      {name}
    </span>
  );
}

/**
 * The repo's hue at the lightness that reads at 4.5:1 on its chip, for light and dark themes. The
 * chip background is the color itself at 12% (light) or 16% (dark) over the card, so the contrast
 * is measured against that blend. Light mode uses the darker paper background to cover chips
 * outside cards too. Yellows and greens need a darker shade than blues.
 */
export function repoColors(repo: string): Record<"--tag" | "--tag-dark", string> {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const light = [...Array(40).keys()]
    .map((i) => 48 - i)
    .find((l) => chipContrast(h, l, [0xf7, 0xf7, 0xf5], 0.12) >= 4.6);
  const dark = [...Array(40).keys()]
    .map((i) => 58 + i)
    .find((l) => chipContrast(h, l, [0x1c, 0x1d, 0x21], 0.16) >= 4.6);
  return { "--tag": `hsl(${h} 65% ${light ?? 25}%)`, "--tag-dark": `hsl(${h} 65% ${dark ?? 80}%)` };
}

/** Contrast of a tag color against the card with that color mixed in at `alpha`. */
export function chipContrast(
  h: number,
  l: number,
  card: [number, number, number],
  alpha: number,
): number {
  const fg = hslToRgb(h, 0.65, l / 100);
  const bg = fg.map((c, i) => c * alpha + (card[i] as number) * (1 - alpha)) as [
    number,
    number,
    number,
  ];
  const [a, b] = [luminance(...fg), luminance(...bg)].sort((x, y) => y - x) as [number, number];
  return (a + 0.05) / (b + 0.05);
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function luminance(r: number, g: number, b: number): number {
  const c = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
}

export function Details({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="text-xs text-muted hover:text-ink"
      >
        {open
          ? "Hide details"
          : "Details: environment, context, connectors, outputs, records, watch log, jobs"}
      </button>
      {open && <div className="mt-3 grid gap-3 md:grid-cols-2">{children}</div>}
    </section>
  );
}

export function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="mt-1 flex items-baseline gap-2 text-base font-semibold">
        {title}
        {count ? <span className="text-sm font-normal text-muted">{count}</span> : null}
      </h2>
      {children}
    </section>
  );
}

export function Item({
  repo,
  tags,
  icon,
  title,
  detail,
  history,
  children,
  onDiscuss,
}: {
  repo: string;
  tags?: string[];
  icon: ReactNode;
  title: ReactNode;
  detail: string;
  /** Failures on the same target, one line each under the detail. */
  history?: string[];
  children?: ReactNode;
  onDiscuss?: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-card px-3 py-2">
      <div className="flex items-start gap-2 text-[15px] md:text-sm">
        {onDiscuss ? (
          <ChatAbout onClick={onDiscuss}>{icon}</ChatAbout>
        ) : (
          <span className="mt-0.5 shrink-0">{icon}</span>
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <RepoTag repo={repo} className="mr-1.5" />
          {title}
        </span>
      </div>
      <p
        className="line-clamp-2 pl-6 text-[13px] text-muted [overflow-wrap:anywhere] md:text-xs"
        title={detail}
      >
        <Refs text={detail} repo={repo} />
      </p>
      {history?.map((h) => (
        <p
          key={h}
          className="line-clamp-2 pl-6 text-[13px] text-bad [overflow-wrap:anywhere] md:text-xs"
          title={h}
        >
          <Refs text={h} repo={repo} />
        </p>
      ))}
      <TagChips tags={tags} />
      {children && (
        <div className="flex flex-wrap items-center gap-1.5 pl-6 pointer-coarse:gap-2">
          {children}
        </div>
      )}
    </div>
  );
}

export function Button({
  children,
  onClick,
  primary,
  wide,
  end,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  primary?: boolean;
  /** Takes the full row on a phone. */
  wide?: boolean;
  /** A way out (Not now, Dismiss, Done): pushed to the far end, away from the action. */
  end?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center justify-center rounded-full px-3 py-1 text-xs disabled:opacity-50 pointer-coarse:min-h-10 pointer-coarse:px-4 pointer-coarse:text-sm ${end ? "ml-auto" : ""} ${primary ? "bg-accent text-white" : "border border-line bg-paper"}${wide ? " max-md:basis-full" : ""}`}
    >
      {children}
    </button>
  );
}

/**
 * A write's summary with its action in bold ("Merge" in "Merge #399: ..."), so cards of
 * different kinds are told apart at a glance, as proposals are by their verb.
 */
export function Lead({ text, repo }: { text: string; repo: string }) {
  const m = text.match(/^(.+?)(?=( #\d|: |$))/);
  const head = m?.[1] ?? text;
  return (
    <>
      <span className="font-semibold">{head}</span>
      <Refs text={text.slice(head.length)} repo={repo} />
    </>
  );
}

/** "Merge joshrotenberg/adrs#399: ..." as "Merge #399: ...", since the repo chip says which. */
export function shortSummary(summary: string): string {
  return summary.replace(/ [\w.-]+\/[\w.-]+#/, " #");
}

export function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

export function firstLine(s: string | null | undefined): string {
  const line = (s ?? "").trim().split("\n")[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}...` : line;
}
