import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const label = "com.joshrotenberg.fio-worker";
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fio-launchd-")));
  fixtures.push(dir);
  const root = join(dir, "checkout & 'work'");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(home);
  mkdirSync(bin);
  const script = join(root, "scripts/install-mac-worker.sh");
  copyFileSync(resolve("scripts/install-mac-worker.sh"), script);
  copyFileSync(resolve("bb.edn"), join(root, "bb.edn"));
  const executable = (name: string, source: string) => {
    const path = join(bin, name);
    writeFileSync(path, source);
    chmodSync(path, 0o755);
  };
  // No test talks to the host's launchd. Only plist validation uses a real macOS tool.
  executable(
    "uname",
    '#!/bin/sh\nif [ -n "$FAKE_OS" ]; then echo "$FAKE_OS"; else echo Darwin; fi\n',
  );
  executable(
    "launchctl",
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = process.env.FAKE_STATE;
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === process.env.FAKE_FAIL) process.exit(5);
switch (args[0]) {
  case 'print': process.exit(fs.existsSync(state) ? 0 : 1);
  case 'list':
    console.log('PID\\tStatus\\tLabel');
    if (fs.existsSync(state)) console.log('123\\t0\\t${label}');
    break;
  case 'bootstrap': fs.writeFileSync(state, 'loaded'); break;
  case 'bootout': fs.unlinkSync(state); break;
  case 'enable': break;
  default: process.exit(9);
}
`,
  );
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const commit = () =>
    execFileSync(git, ["-C", root, "commit", "--allow-empty", "-m", "test"], { env: gitEnv });
  execFileSync(git, ["init", "-b", "main", root]);
  commit();
  executable(
    "git",
    `#!${process.execPath}
const {execFileSync} = require('node:child_process');
const args = process.argv.slice(2);
const git = ${JSON.stringify(git)};
if (args[0] === 'clone') {
  args[3] = ${JSON.stringify(root)};
  execFileSync(git, args, {stdio: 'inherit'});
  execFileSync(git, ['-C', args[4], 'remote', 'set-url', 'origin', 'https://github.com/joshrotenberg/fio.git']);
} else if (args[2] === 'fetch') {
  execFileSync(git, ['-C', args[1], 'fetch', ${JSON.stringify(root)}, 'main:refs/remotes/origin/main'], {stdio: 'inherit'});
} else execFileSync(git, args, {stdio: 'inherit'});
`,
  );
  executable("npm", '#!/bin/sh\npwd >> "$FAKE_NPM"\n');
  const env = {
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_NPM: join(dir, "npm-calls"),
    FAKE_STATE: join(dir, "loaded"),
    FAKE_CALLS: join(dir, "calls"),
  };
  const run = (action = "install", extra: Record<string, string> = {}) =>
    spawnSync("/bin/bash", [script, action], {
      cwd: dir, // The install must resolve the checkout independently of the caller.
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  const plist = join(home, "Library/LaunchAgents", `${label}.plist`);
  const config = () =>
    JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }),
    );
  const calls = (): string[][] =>
    existsSync(env.FAKE_CALLS)
      ? readFileSync(env.FAKE_CALLS, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const worker = join(home, "Library/Application Support/fio/worker");
  return { dir, root, home, worker, script, env, plist, run, config, calls, commit, git };
}

describe.skipIf(process.platform !== "darwin")("Mac worker LaunchAgent", () => {
  it("saves escaped configuration and replaces a loaded agent on reinstall", () => {
    const f = setup();
    const token = "secret<&\"'>";
    writeFileSync(join(f.root, "fio.token"), `${token}\n`);
    const url = "https://capo.example/?one=1&two=2";
    const log = join(f.home, "logs & output/worker.log");
    const installed = f.run("install", {
      FIO_URL: url,
      FIO_WORKER_JOBS: "3",
      FIO_WORKER_LOG: log,
      FIO_DATA: "my data",
      FIO_WORK_DIR: "my work",
    });
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stdout + installed.stderr).not.toContain(token);
    expect(f.config()).toEqual({
      Label: label,
      ProgramArguments: [process.execPath, join(f.worker, "src/worker/main.ts")],
      WorkingDirectory: f.worker,
      EnvironmentVariables: {
        HOME: f.home,
        PATH: f.env.PATH,
        FIO_URL: url,
        FIO_TOKEN: token,
        FIO_WORKER_JOBS: "3",
        FIO_DATA: join(f.root, "my data"),
        FIO_WORK_DIR: join(f.root, "my work"),
      },
      KeepAlive: true,
      RunAtLoad: true,
      StandardOutPath: log,
      StandardErrorPath: log,
    });
    expect(statSync(f.plist).mode & 0o777).toBe(0o600);
    const domain = `gui/${process.getuid?.()}`;
    expect(f.calls()).toEqual([
      ["print", `${domain}/${label}`],
      ["enable", `${domain}/${label}`],
      ["bootstrap", domain, f.plist],
    ]);
    expect(f.run("install", { FIO_TOKEN: "replacement" }).status).toBe(0);
    expect(f.config().EnvironmentVariables.FIO_TOKEN).toBe("replacement");
    expect(
      f
        .calls()
        .slice(-4)
        .map((c) => c[0]),
    ).toEqual(["print", "bootout", "enable", "bootstrap"]);
  });

  it("isolates development branches, fast-forwards on reinstall, and honors an override", () => {
    const f = setup();
    const worker = join(f.home, "custom worker");
    const options = { FIO_WORKER_HOME: worker };
    expect(f.run("install", options).status).toBe(0);
    const head = (root: string) =>
      execFileSync(f.git, ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const before = head(worker);
    f.commit();
    expect(f.run("install", options).status).toBe(0);
    expect(head(worker)).toBe(head(f.root));
    expect(head(worker)).not.toBe(before);
    execFileSync(f.git, ["-C", f.root, "checkout", "-b", "feat/development"]);
    f.commit();
    expect(head(worker)).not.toBe(head(f.root));
    expect(f.config().WorkingDirectory).toBe(worker);
    expect(readFileSync(f.env.FAKE_NPM, "utf8").trim().split("\n")).toEqual([worker, worker]);
    writeFileSync(join(worker, "untracked"), "preserve");
    expect(f.run("install", options).status).not.toBe(0);
    expect(readFileSync(join(worker, "untracked"), "utf8")).toBe("preserve");
  });

  it("uses local defaults and falls back to the data token", () => {
    const f = setup();
    mkdirSync(join(f.root, "data"));
    writeFileSync(join(f.root, "data/fio.token"), "local-token\n");
    expect(f.run().status).toBe(0);
    expect(f.config().EnvironmentVariables).toMatchObject({
      FIO_URL: "http://localhost:8080",
      FIO_TOKEN: "local-token",
      FIO_WORKER_JOBS: "2",
      FIO_WORK_DIR: join(f.root, "data/work"),
    });
    expect(f.config().StandardErrorPath).toBe(join(f.home, "Library/Logs/fio-worker.log"));
  });

  it("reports status without secrets and uninstalls idempotently without Node or tokens", () => {
    const f = setup();
    expect(f.run().status).toBe(0);
    const log = f.config().StandardOutPath;
    writeFileSync(log, "keep these logs");
    mkdirSync(join(f.root, "data"));
    const workerData = join(f.root, "data/keep");
    writeFileSync(workerData, "keep data");
    const extra = { PATH: `${join(f.dir, "bin")}:/usr/bin:/bin`, FIO_WORKER_JOBS: "invalid" };
    const status = f.run("status", extra);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(`123\t0\t${label}`);
    expect(status.stdout).not.toContain("FIO_TOKEN");
    expect(f.run("uninstall", extra).status).toBe(0);
    expect(existsSync(f.plist)).toBe(false);
    expect(f.run("uninstall", extra).status).toBe(0);
    expect(f.run("status", extra).status).toBe(1);
    expect(readFileSync(log, "utf8")).toBe("keep these logs");
    expect(existsSync(workerData)).toBe(true);
    expect(existsSync(join(f.worker, ".git"))).toBe(true);
  });

  it("keeps a loaded agent intact when replacement validation or bootout fails", () => {
    const f = setup();
    expect(f.run().status).toBe(0);
    const original = readFileSync(f.plist, "utf8");
    for (const jobs of ["0", "-1", "1.5", "no"]) {
      expect(f.run("install", { FIO_WORKER_JOBS: jobs }).status).not.toBe(0);
    }
    expect(f.calls().some((c) => c[0] === "bootout")).toBe(false);
    expect(readFileSync(f.plist, "utf8")).toBe(original);
    expect(f.run("uninstall", { FAKE_FAIL: "bootout" }).status).not.toBe(0);
    expect(existsSync(f.plist)).toBe(true);
  });

  it("propagates load failures and rejects unsupported platforms and commands", () => {
    const f = setup();
    expect(f.run("install", { FAKE_FAIL: "bootstrap" }).status).not.toBe(0);
    expect(f.run("status").status).toBe(1);
    expect(f.run("invalid").status).toBe(1);
    expect(f.run("install", { FAKE_OS: "Linux" }).status).toBe(1);
  });

  it.skipIf(spawnSync("bb", ["--version"]).status !== 0)(
    "wraps the lifecycle with bb worker",
    () => {
      const f = setup();
      const run = (action: string) =>
        spawnSync("bb", ["worker", action], {
          cwd: f.root,
          env: { ...f.env, FIO_URL: "https://capo.example", FIO_WORKER_JOBS: "4" },
          encoding: "utf8",
        });
      const install = run("install");
      expect(install.status, install.stderr).toBe(0);
      expect(f.config().EnvironmentVariables).toMatchObject({
        FIO_URL: "https://capo.example",
        FIO_WORKER_JOBS: "4",
      });
      expect(run("status").status).toBe(0);
      expect(run("uninstall").status).toBe(0);
      expect(existsSync(f.plist)).toBe(false);
      expect(run("status").status).not.toBe(0);
    },
  );
});
