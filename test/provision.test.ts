import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseToolSpec, provisionKind } from "../src/worker/kinds/provision.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";

const repo = mkdtempSync(join(tmpdir(), "fio-prov-"));
writeFileSync(join(repo, "Cargo.toml"), "[package]");
writeFileSync(join(repo, "bb.edn"), "{}");
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const ctx = (): KindContext & { events: string[] } => {
  const events: string[] = [];
  return {
    events,
    job: {} as KindContext["job"],
    signal: new AbortController().signal,
    dataDir: "/tmp",
    rules: "",
    env: {},
    emit: (e) => events.push(`${e.type} ${e.text}`),
    repoPath: () => repo,
  };
};

describe("provision kind", () => {
  it("parses specs, reports a dry run, installs what is missing, and refuses without mise", async () => {
    expect(parseToolSpec("zig@0.14.0")).toEqual({ tool: "zig", version: "0.14.0" });
    expect(parseToolSpec("rust")).toEqual({ tool: "rust" });
    const installs: string[] = [];
    const kind = provisionKind({
      install: async (t) => {
        installs.push(t.version ? `${t.tool}@${t.version}` : t.tool);
      },
      installed: async () => ["babashka", "mise"],
    });
    const dry = await kind.run({ repo: "x/y", dry: true }, ctx());
    expect(dry.done).toBe("Dry run. Present: babashka. Would install: rust.");
    expect(installs).toEqual([]);
    const c = ctx();
    const real = await kind.run({ repo: "x/y", tools: ["zig@0.14.0"] }, c);
    expect(installs).toEqual(["rust", "zig@0.14.0"]);
    expect(real.done).toBe("Installed rust, zig@0.14.0; present babashka.");
    expect(c.events[0]).toBe("status needs rust, babashka, zig; missing rust, zig");
    const noMise = provisionKind({ install: async () => {}, installed: async () => ["babashka"] });
    await expect(noMise.run({ repo: "x/y" }, ctx())).rejects.toThrow("mise is not installed");
    const failing = provisionKind({
      install: async () => {
        throw new Error("network");
      },
      installed: async () => ["mise"],
    });
    await expect(failing.run({ tools: ["rust"] }, ctx())).rejects.toThrow(
      "provision failed: rust: network",
    );
  });
});
