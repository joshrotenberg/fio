import { describe, expect, it } from "vitest";
import { askReason, repoColors } from "../src/client/components/Home.tsx";

/** WCAG contrast of an `hsl(h s% l%)` color over a card, with the chip tint mixed in at alpha. */
function contrastOf(hsl: string, card: number[], alpha: number): number {
  const [h, s, l] = (hsl.match(/[\d.]+/g) ?? []).map(Number) as [number, number, number];
  const k = (n: number) => (n + h / 30) % 12;
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => l / 100 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const fg = [f(0), f(8), f(4)].map((x) => x * 255);
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const lum = (c: number[]) =>
    0.2126 * lin(c[0] as number) + 0.7152 * lin(c[1] as number) + 0.0722 * lin(c[2] as number);
  const bg = fg.map((c, i) => c * alpha + (card[i] as number) * (1 - alpha));
  const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe("repo tag colors", () => {
  it.each([
    "joshrotenberg/fio",
    "joshrotenberg/adrs",
    "joshrotenberg/parole",
    "joshrotenberg/snodo",
    "a/b",
  ])("%s reads at 4.5:1 on cards and paper in both themes", (repo) => {
    const c = repoColors(repo);
    expect(contrastOf(c["--tag"], [255, 255, 255], 0.12)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOf(c["--tag"], [0xf7, 0xf7, 0xf5], 0.12)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOf(c["--tag-dark"], [0x1c, 0x1d, 0x21], 0.16)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOf(c["--tag-dark"], [0x11, 0x12, 0x14], 0.16)).toBeGreaterThanOrEqual(4.5);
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
