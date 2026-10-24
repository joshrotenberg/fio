import { describe, expect, it } from "vitest";
import { askReason, repoColors } from "../src/client/components/Home.tsx";

/** WCAG contrast of an `hsl(h s% l%)` color against a background luminance. */
function contrastOf(hsl: string, bg: number): number {
  const [h, s, l] = (hsl.match(/[\d.]+/g) ?? []).map(Number) as [number, number, number];
  const k = (n: number) => (n + h / 30) % 12;
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => l / 100 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const lin = (x: number) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  const lum = 0.2126 * lin(f(0)) + 0.7152 * lin(f(8)) + 0.0722 * lin(f(4));
  const [hi, lo] = lum > bg ? [lum, bg] : [bg, lum];
  return (hi + 0.05) / (lo + 0.05);
}

describe("repo tag colors", () => {
  const darkCard = 0.0122; // #1c1d21
  it.each([
    "joshrotenberg/fio",
    "joshrotenberg/adrs",
    "joshrotenberg/parole",
    "joshrotenberg/snodo",
    "a/b",
  ])("%s reads at 4.5:1 on a light and a dark card", (repo) => {
    const c = repoColors(repo);
    expect(contrastOf(c["--tag"], 1)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOf(c["--tag-dark"], darkCard)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("askReason", () => {
  it("says why a proposal asks in a few words", () => {
    expect(askReason("3 earlier attempt(s) failed")).toBe("Asking: failed 3 times");
    expect(askReason("1 earlier attempt(s) failed")).toBe("Asking: failed 1 time");
    expect(askReason("not labelled p1 with a small or medium size")).toBe(
      "Asking: not p1, or size not S/M",
    );
    expect(askReason("public repo")).toBe("Asking: public repo");
  });
});
