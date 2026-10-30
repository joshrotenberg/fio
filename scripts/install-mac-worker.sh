#!/usr/bin/env bash
# Install, remove, or inspect the current user's Mac worker LaunchAgent.
set -euo pipefail

if [ "$(uname -s)" != Darwin ]; then
  echo "install-mac-worker: this script requires macOS" >&2
  exit 1
fi

label=com.joshrotenberg.fio-worker
agents="$HOME/Library/LaunchAgents"
plist="$agents/$label.plist"
domain="gui/$(id -u)"
service="$domain/$label"

log() { echo "install-mac-worker: $*"; }
unload() {
  if launchctl print "$service" >/dev/null 2>&1; then
    launchctl bootout "$service"
  fi
}

case "${1:-install}" in
  status)
    # Listing all jobs gives PID, exit status, and label without exposing FIO_TOKEN.
    if state=$(launchctl list | awk -v label="$label" '$3 == label { print; found=1 } END { if (!found) exit 1 }'); then
      printf 'PID\tLast exit\tLabel\n%s\n' "$state"
    else
      log "$label is not loaded"
      exit 1
    fi
    exit 0
    ;;
  uninstall)
    unload
    rm -f "$plist"
    log "$label removed; logs and worker data kept"
    exit 0
    ;;
  install) ;;
  *) echo "usage: scripts/install-mac-worker.sh [install|uninstall|status]" >&2; exit 1 ;;
esac

cd "$(dirname "$0")/.."
umask 077
mkdir -p "$agents"
tmp=$(mktemp "$agents/.fio-worker.XXXXXX")
trap 'rm -f "$tmp"' EXIT

# Generate XML with Node rather than interpolating shell values into a plist. Paths,
# URLs, and tokens may contain XML characters; ProgramArguments never uses a shell.
node --input-type=module > "$tmp" <<'NODE'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';

if (Number(process.versions.node.split('.')[0]) < 24) {
  throw new Error('the worker requires Node 24 or newer');
}
const source = process.cwd();
const env = process.env;
const data = resolve(env.FIO_DATA || 'data');
const tokenFile = [resolve('fio.token'), resolve(data, 'fio.token')].find(existsSync);
const token = env.FIO_TOKEN || (tokenFile ? readFileSync(tokenFile, 'utf8').trim() : '');
const jobs = env.FIO_WORKER_JOBS || '2';
if (!/^[1-9]\d*$/.test(jobs)) throw new Error('FIO_WORKER_JOBS must be a positive integer');
const root = resolve(env.FIO_WORKER_HOME || `${env.HOME}/Library/Application Support/fio/worker`);
if (root === source || (existsSync(root) && realpathSync(root) === realpathSync(source))) {
  throw new Error('FIO_WORKER_HOME must be separate from the installing checkout');
}
const log = resolve(env.FIO_WORKER_LOG || `${env.HOME}/Library/Logs/fio-worker.log`);
mkdirSync(dirname(log), { recursive: true });
const environment = {
  HOME: env.HOME,
  PATH: env.PATH,
  FIO_URL: env.FIO_URL || `http://localhost:${env.PORT || 8080}`,
  FIO_TOKEN: token,
  FIO_WORKER_JOBS: jobs,
  FIO_DATA: data,
  FIO_WORK_DIR: resolve(env.FIO_WORK_DIR || `${data}/work`),
};
// Optional worker settings set in the installing shell are kept, so a launchd worker runs
// the way a hand-started one did (a lane token budget, a fixed id). Unset ones keep their
// defaults in the worker.
for (const key of [
  'FIO_WORKER_ID', 'FIO_WORKER_PLACE', 'FIO_REPOS', 'FIO_SELF_REPO', 'FIO_UPDATE_MINUTES',
  'FIO_CACHE_MB', 'FIO_AUTO_PROVISION', 'FIO_CLAUDE_ARGS', 'FIO_CLAUDE_SETTINGS',
  'FIO_CODEX_ARGS', 'FIO_LANE_HARNESS', 'FIO_LANE_IDLE_MINUTES', 'FIO_LANE_ITEMS',
  'FIO_LANE_TOKENS',
]) {
  if (env[key]) environment[key] = env[key];
}
// Stop the old process before changing its code or dependencies.
const service = `gui/${process.getuid()}/com.joshrotenberg.fio-worker`;
let loaded = false;
try { execFileSync('launchctl', ['print', service], { stdio: 'ignore' }); loaded = true; }
catch { /* Not loaded. */ }
if (loaded) execFileSync('launchctl', ['bootout', service]);
const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const remote = 'https://github.com/joshrotenberg/fio.git';
if (!existsSync(root)) {
  mkdirSync(dirname(root), { recursive: true });
  execFileSync('git', ['clone', '--branch', 'main', remote, root], { stdio: 'inherit' });
} else {
  if (git(['rev-parse', '--show-toplevel']) !== realpathSync(root))
    throw new Error('FIO_WORKER_HOME must be a standalone clone');
  if (git(['rev-parse', '--git-common-dir']) !== '.git')
    throw new Error('FIO_WORKER_HOME must not be a worktree');
  if (git(['remote', 'get-url', 'origin']) !== remote)
    throw new Error('worker clone origin must be ' + remote);
  if (git(['symbolic-ref', '--short', 'HEAD']) !== 'main' || git(['status', '--porcelain']))
    throw new Error('worker clone must be on clean main');
  git(['fetch', 'origin', 'main']);
  git(['merge', '--ff-only', 'origin/main']);
}
execFileSync('npm', ['ci'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
})[c]);
const string = (s) => `<string>${xml(s)}</string>`;
console.log(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string('com.joshrotenberg.fio-worker')}
  <key>ProgramArguments</key><array>${string(process.execPath)}${string(resolve(root, 'src/worker/main.ts'))}</array>
  <key>WorkingDirectory</key>${string(root)}
  <key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([k, v]) => `<key>${xml(k)}</key>${string(v)}`).join('')}</dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key>${string(log)}
  <key>StandardErrorPath</key>${string(log)}
</dict>
</plist>`);
NODE

plutil -lint "$tmp" >/dev/null
mv -f "$tmp" "$plist"
launchctl enable "$service"
launchctl bootstrap "$domain" "$plist"
log "$label installed and started; use bb worker status to inspect it"
