import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  detectToolchains,
  installedToolchains,
  missingToolchains,
  parseFioToml,
  parseToolVersions,
} from "../src/worker/toolchains.ts";

const dirs: string[] = [];
const repoWith = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "fio-tc-"));
  dirs.push(d);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("toolchains", () => {
  it("parses .tool-versions and the fio.toml table", () => {
    expect(parseToolVersions("erlang 27.1 # otp\nelixir 1.18.0\n\nnode\n")).toEqual([
      { tool: "erlang", version: "27.1" },
      { tool: "elixir", version: "1.18.0" },
      { tool: "node" },
    ]);
    expect(parseFioToml('[other]\nx = "1"\n[toolchains]\nzig = "0.14.0"\nrust = "*"\n')).toEqual([
      { tool: "zig", version: "0.14.0" },
      { tool: "rust" },
    ]);
  });

  it("detects toolchains from repo files, with pins and overrides", () => {
    const d = repoWith({
      "Cargo.toml": "[package]",
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.82.0"',
      "mix.exs": "defmodule X do end",
      ".tool-versions": "erlang 27.1\nelixir 1.18.0",
      "package.json": "{}",
      ".nvmrc": "v24.1.0\n",
      "bb.edn": "{}",
      "go.mod": "module x\n\ngo 1.23\n",
      "fio.toml": '[toolchains]\nzig = "0.14.0"\nnode = "22"\n',
    });
    expect(detectToolchains(d)).toEqual([
      { tool: "rust", version: "1.82.0" },
      { tool: "erlang", version: "27.1" },
      { tool: "elixir", version: "1.18.0" },
      { tool: "node", version: "22" },
      { tool: "babashka" },
      { tool: "go", version: "1.23" },
      { tool: "zig", version: "0.14.0" },
    ]);
    expect(detectToolchains(repoWith({ "README.md": "" }))).toEqual([]);
  });

  it("lists installed tools from mise or probes, and what is missing", async () => {
    const calls: string[] = [];
    const run = (async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "mise")
        return { stdout: JSON.stringify({ node: [{ version: "24" }], rust: [] }), stderr: "" };
      if (cmd === "cargo" || cmd === "bb") return { stdout: "", stderr: "" };
      throw new Error("not found");
    }) as unknown as Parameters<typeof installedToolchains>[0];
    const installed = await installedToolchains(run);
    expect(installed).toEqual(["babashka", "mise", "node", "rust"]);
    expect(calls).toContain("mise");
    expect(
      missingToolchains(
        [{ tool: "rust" }, { tool: "zig", version: "0.14.0" }, { tool: "node" }],
        installed,
      ),
    ).toEqual([{ tool: "zig", version: "0.14.0" }]);
  });
});
