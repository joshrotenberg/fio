# Jobs and workers

The capo is a broker. It turns the conversation (and, later, repo state) into jobs on a queue
in its database; workers claim them and do the work. A worker is a process on a machine with
the repos, `gh`, and `claude`:

```sh
npm run worker       # or: bb worker
```

It reads `FIO_URL` (default `http://localhost:8080`), the token, `FIO_WORK_DIR` (default
`data/work`), and `FIO_WORKER_JOBS` (default 2), declares what it has (kinds, credentials, the
repos the capo manages), and long-polls the capo for jobs. A worker never works in your own
checkout: each repo gets a base clone under the work dir, each job a worktree on a `job/<id>`
branch from the default branch, removed when the job ends and kept a day when it failed.
Build caches live beside the clone, shared per repo and outside the worktrees
(`CARGO_TARGET_DIR`, `MIX_BUILD_PATH`, `MIX_DEPS_PATH`, `npm_config_cache`, Zig and Go
caches), dropped when over `FIO_CACHE_MB` (default 20000). `bb worker clean` prunes kept
worktrees and oversized caches and reports sizes.

On the Mac, install a launchd user agent from any development checkout. The installer clones
`joshrotenberg/fio` on `main` into `~/Library/Application Support/fio/worker`
(`FIO_WORKER_HOME` overrides), or fetches and fast-forwards an existing clean clone, and runs
`npm ci` there. This clone is only for the worker; never use it for development. Switching
branches in the development checkout does not affect the worker or its self-updates. Stop
any worker started by hand first so it does not compete with the agent:

```sh
FIO_URL=https://<capo-url> bb worker install
bb worker status
tail -f ~/Library/Logs/fio-worker.log
bb worker uninstall
```

Without bb, run `scripts/install-mac-worker.sh install|uninstall|status`. Installation writes
`~/Library/LaunchAgents/com.joshrotenberg.fio-worker.plist` and starts it in the current
user's login session, without sudo. It starts again at login after a reboot and restarts
after any exit, including a self-update. The Mac must be awake and the user logged in;
the worker reconnects when the capo sleeps or the network drops.

The installer saves `FIO_URL` (default `http://localhost:8080`, or the bb target), `FIO_TOKEN`
(otherwise read from this checkout's `fio.token`, then `FIO_DATA/fio.token`), and
`FIO_WORKER_JOBS` (default 2). It also saves the installing shell's `PATH`, the resolved Node
executable, and absolute `FIO_DATA` and `FIO_WORK_DIR` paths, so `gh`, `claude`, `codex`, and
toolchains remain available outside the shell. Sign those tools in before installing. Both
stdout and stderr append to `~/Library/Logs/fio-worker.log`; set `FIO_WORKER_LOG` at install
time to choose another path. The plist is readable only by its owner because it contains the
token. Re-run install to replace the configuration or refresh paths after changing Node;
changes to shell variables or the token file do not alter an installed agent. Status shows
the PID and last exit code without printing the token, and exits 1 when the agent is not
loaded. Uninstall stops and removes the agent, keeping the dedicated worker clone, logs, and caches.

Self-update: every `FIO_UPDATE_MINUTES` (default 10; 0 turns it off), a worker with no job
running fetches `origin/main` of the fio checkout it runs from. When `main` has moved past the
commit the worker started from, and the checkout is on `main` with no local changes and
fast-forwards, the worker stops claiming, fast-forwards, runs `npm ci`, records a `restart`
job on the capo, and exits 75. `npm run worker` runs it under a small supervisor that starts it
again on 75; under launchd any exit restarts it. It never updates while a job runs. When
`npm ci` fails, the checkout goes back to the old commit, the failure is recorded as a failed
`restart` job, and the worker keeps running the old code.

Toolchains: a repo says what it needs through its files (`Cargo.toml` and `rust-toolchain`,
`mix.exs`, `.tool-versions`, `package.json` with `.nvmrc`, `build.zig`, `bb.edn`, `go.mod`,
`pyproject.toml`) or a `[toolchains]` table in `fio.toml`. A worker declares what it has (from
`mise ls` when mise is installed, else by probing the commands), and placement matches the two;
a worker with mise counts as able to install the rest. Before a job, a worker that lacks a tool
the repo needs provisions it with `mise use -g` (`FIO_AUTO_PROVISION=0` turns that off), and a
`provision` job (`bb enqueue provision owner/name '{"repo":"owner/name","dry":true}'`) reports
or installs on demand. A fresh Linux host becomes a worker with `scripts/provision-worker.sh`
(mise, node, gh); on a Sprite, provision once, checkpoint, and clone workers from it. Kinds: `shell` (a command
in a repo checkout), `claude-code` (`claude -p` in a repo checkout, unattended by default;
`FIO_CLAUDE_ARGS` changes its flags), `codex` (`codex exec` in a repo checkout,
`--dangerously-bypass-approvals-and-sandbox` by default, like the claude-code kind; `FIO_CODEX_ARGS` changes its flags), and `subagent` (fio's own provider interface
for LLM-only work). Agent jobs alternate between the harnesses live workers can run, by jobs
this month, so both subscriptions stay in use; `kind: agent` on `enqueue_job` asks for that.
Every agent job gets the rules in `skills/` prepended to its instructions. The worker is one
implementation of a small protocol (claim, events, finish, plus the report shape); any
process with the URL and the token can be a worker: see [docs/worker-protocol.md](docs/worker-protocol.md). Each job carries a
profile, a model tier (cheap, mid, strong) and an effort (low, medium, high), from a table per
action in `src/server/profiles.ts`: implementing and reviewing strong at high, fixing checks
and conflicts mid at medium, marking ready and merging cheap at low, research mid. Tiers map
to models per harness (claude-code: haiku, sonnet, opus; codex: the configured model with the
effort setting, or `FIO_CODEX_MODELS="strong=...,mid=...,cheap=..."`). A job's input can
override the profile, a retry after a failure moves one step up, and the Jobs panel shows it. Every job ends in the same report: done, next, blockers, decisions, snippet,
and attention items (questions, approvals, choices) answered in the Jobs panel. An item can
name one option as `recommended`, shown as the primary button.
