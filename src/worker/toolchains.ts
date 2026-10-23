import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** A toolchain a repo needs or a worker has: a mise tool name and an optional version. */
export type Toolchain = { tool: string; version?: string };

/** The tools fio knows how to detect and probe, with the command that proves presence. */
export const PROBES: Record<string, string[]> = {
  rust: ["cargo", "--version"],
  erlang: ["erl", "-noshell", "-eval", "halt()."],
  elixir: ["elixir", "--version"],
  node: ["node", "--version"],
  zig: ["zig", "version"],
  babashka: ["bb", "--version"],
  go: ["go", "version"],
  python: ["python3", "--version"],
};

/** `.tool-versions` (asdf and mise): `tool version` per line, `#` comments. */
export function parseToolVersions(text: string): Toolchain[] {
  const out: Toolchain[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [tool, version] = line.split(/\s+/);
    if (tool) out.push(version ? { tool, version } : { tool });
  }
  return out;
}

/** The `[toolchains]` table of fio.toml: `tool = "version"` lines, `"*"` for any. */
export function parseFioToml(text: string): Toolchain[] {
  const out: Toolchain[] = [];
  let inTable = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (/^\[.*\]$/.test(line)) {
      inTable = line === "[toolchains]";
      continue;
    }
    if (!inTable) continue;
    const m = /^([\w.-]+)\s*=\s*"([^"]*)"$/.exec(line);
    if (m?.[1]) out.push(m[2] && m[2] !== "*" ? { tool: m[1], version: m[2] } : { tool: m[1] });
  }
  return out;
}

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

/** What a repo needs, from its files. Later entries win, and fio.toml wins over everything. */
export function detectToolchains(repo: string): Toolchain[] {
  const found = new Map<string, Toolchain>();
  const add = (t: Toolchain) => found.set(t.tool, t.version ? t : (found.get(t.tool) ?? t));
  if (existsSync(join(repo, "Cargo.toml"))) {
    const pin =
      /channel\s*=\s*"([^"]+)"/.exec(read(join(repo, "rust-toolchain.toml")))?.[1] ??
      read(join(repo, "rust-toolchain")).trim();
    add(pin ? { tool: "rust", version: pin } : { tool: "rust" });
  }
  if (existsSync(join(repo, "mix.exs"))) {
    add({ tool: "erlang" });
    add({ tool: "elixir" });
  }
  if (existsSync(join(repo, "package.json"))) {
    const pin = (read(join(repo, ".nvmrc")) || read(join(repo, ".node-version")))
      .trim()
      .replace(/^v/, "");
    add(pin ? { tool: "node", version: pin } : { tool: "node" });
  }
  if (existsSync(join(repo, "build.zig"))) add({ tool: "zig" });
  if (existsSync(join(repo, "bb.edn"))) add({ tool: "babashka" });
  if (existsSync(join(repo, "go.mod"))) {
    const pin = /^go\s+(\S+)/m.exec(read(join(repo, "go.mod")))?.[1];
    add(pin ? { tool: "go", version: pin } : { tool: "go" });
  }
  if (existsSync(join(repo, "pyproject.toml"))) add({ tool: "python" });
  for (const t of parseToolVersions(read(join(repo, ".tool-versions")))) add(t);
  for (const t of parseFioToml(read(join(repo, "fio.toml")))) add(t);
  return [...found.values()];
}

/**
 * Tools present on this machine: from mise when it is there (and "mise" itself, which means
 * the rest can be installed), else by probing commands.
 */
export async function installedToolchains(run = exec): Promise<string[]> {
  const out = new Set<string>();
  try {
    const { stdout } = await run("mise", ["ls", "--json", "--installed"]);
    out.add("mise");
    const parsed = JSON.parse(stdout) as Record<string, unknown[]>;
    for (const [tool, versions] of Object.entries(parsed)) if (versions.length) out.add(tool);
  } catch {}
  await Promise.all(
    Object.entries(PROBES).map(async ([tool, [cmd, ...args]]) => {
      if (out.has(tool)) return;
      try {
        await run(cmd as string, args);
        out.add(tool);
      } catch {}
    }),
  );
  return [...out].sort();
}

/** Needs minus what is installed, by tool name; versions are mise's concern on install. */
export function missingToolchains(needed: Toolchain[], installed: string[]): Toolchain[] {
  return needed.filter((t) => !installed.includes(t.tool));
}
