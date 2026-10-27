import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeCode } from "../src/worker/kinds/claude-code.ts";
import { codex } from "../src/worker/kinds/codex.ts";
import type { KindContext } from "../src/worker/kinds/types.ts";

const report = { done: "ok", next: "", blockers: "", decisions: "", snippet: "", attention: [] };

/** A fake binary on PATH that records its arguments and stdin, then answers like the real one. */
function fake(name: string, answer: string) {
  const dir = mkdtempSync(join(tmpdir(), `fio-fake-${name}-`));
  const seen = join(dir, "seen.json");
  writeFileSync(
    join(dir, name),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const at = (flag) => args[args.indexOf(flag) + 1];
  const report = ${JSON.stringify(JSON.stringify(report))};
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  ${answer}
});
`,
  );
  chmodSync(join(dir, name), 0o755);
  return { dir, seen };
}

function ctx(dir: string, dataDir: string): KindContext {
  return {
    job: {} as KindContext["job"],
    signal: new AbortController().signal,
    emit: () => {},
    repoPath: () => dir,
    dataDir,
    rules: "RULES",
    env: { PATH: `${dir}:${process.env.PATH}` },
  };
}

const big = "x".repeat(300_000);

describe("worker kinds with a long prompt", () => {
  it("claude-code sends the prompt on stdin and the system text in a file", async () => {
    const { dir, seen } = fake(
      "claude",
      `const file = at("--append-system-prompt-file");
  fs.writeFileSync("seen.json", JSON.stringify({ args, input: input.length, file, system: fs.readFileSync(file, "utf8") }));
  out({ type: "result", structured_output: JSON.parse(report) });`,
    );
    const r = await claudeCode.run({ repo: "o/r", prompt: big }, ctx(dir, dir));
    expect(r.done).toBe("ok");
    const s = JSON.parse(readFileSync(seen, "utf8"));
    expect(s.input).toBe(300_000);
    expect(s.system).toContain("RULES");
    expect(s.system).toContain("claude-code harness");
    expect(s.args.join(" ").length).toBeLessThan(5000);
    expect(s.args).not.toContain("--append-system-prompt");
    expect(existsSync(s.file)).toBe(false);
  });

  it("codex sends the rules and prompt on stdin", async () => {
    const { dir, seen } = fake(
      "codex",
      `fs.writeFileSync("seen.json", JSON.stringify({ args, input }));
  fs.writeFileSync(at("-o"), report);`,
    );
    const r = await codex.run({ repo: "o/r", prompt: big }, ctx(dir, dir));
    expect(r.done).toBe("ok");
    const s = JSON.parse(readFileSync(seen, "utf8"));
    expect(s.input.length).toBeGreaterThan(300_000);
    expect(s.input.startsWith("RULES")).toBe(true);
    expect(s.input.endsWith(big)).toBe(true);
    expect(s.args.at(-1)).toBe("-");
    expect(s.args.join(" ").length).toBeLessThan(5000);
  });
});
