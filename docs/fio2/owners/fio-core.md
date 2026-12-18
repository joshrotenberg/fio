# Owner notes: fio-core

## Responsible for

- Package A (the skeleton): the Phoenix app, node identity, the facility
  template, the generated MCP endpoint and its tokens, the result and error
  shapes, minimal Activity, the fake-backend test setup, CI, and the release.
- After A: the conventions in `design.md` and the Activity facility.

## In flight

| Slice | Branch | State |
|---|---|---|
| PR 1: fresh tree, Phoenix app, CI | `fio2/a-skeleton` | #175, merged |
| PR 2: node identity, facility template, MCP endpoint, `nodes_self`, tool reference | `fio2/a-template` | #176, merged |
| PR 3: Activity, fake-backend test setup, live tail page | `fio2/a-activity` | #177, open |
| PR 4: one-command laptop release | `fio2/a-release` | open |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | fio 1 parked at `fio-1` (origin/main at f2623d1) | Brief A step 1 |
| 2026-12-18 | Elixir 1.20.5, OTP 29.2, Phoenix 1.8.19, LiveView 1.2, pinned in `.tool-versions` | Latest stable on 2026-12-18 |
| 2026-12-18 | Default port 4747 | Keeps clear of 4000 (other Phoenix apps) and 4790 (gen_agent_server) |
| 2026-12-18 | No Node and no asset pipeline: daisyUI 5 and Tailwind 4 browser build from CDN, Phoenix and LiveView JS served from the hex packages | Ported from custode's `lib/custode_web/layouts.ex` |
| 2026-12-18 | MCP is served inside the Phoenix endpoint at `/mcp` with `snodo_plug`, mounted before `Plug.Parsers` (`Fio.MCP.Gate`) | One port for screens and tools; custode does the same |
| 2026-12-18 | Host, Origin and bearer checks ported from gen_agent_server's `RequestGate` into `Fio.MCP.Gate`; snodo's own Host/Origin checks get the same lists | "as gen_agent_server does" (Brief A step 5) |
| 2026-12-18 | Tokens: config, else `FIO_*_TOKEN`, else `<data_dir>/tokens.json` created on first start (0600) | Survives restarts; nothing to set up on the laptop |
| 2026-12-18 | Scoped principals (from the agents owner): `config :fio, Fio.MCP, principals:` adds named scoped tokens; `Tokens.access_for/2` returns `{:ok, access, principal}` and the gate passes the principal to the caller; every token must differ | Package C scoped principals |
| 2026-12-18 | Errors over MCP are `isError` results whose text is `{ok:false,error:{code,message}}`, not structured content | snodo sends no structured content with an error result and MCP checks no schema on errors. design.md Conventions updated |
| 2026-12-18 | Access: the MCP policy only filters `tools/list`; a call from a level that may not use a tool gets fio's `forbidden` shape from `Fio.Facility.Call` | One error shape (Codex review of PR 2) |
| 2026-12-18 | Schemas may use only keywords snodo's Basic validator enforces, plus annotations; others fail at compile time. `ok` is reserved in output schemas | Nothing advertised that is not enforced (Codex review of PR 2) |
| 2026-12-18 | The template validates the success payload against the declared output schema itself, so a bad payload is an `internal` error result and not a JSON-RPC failure | One place for shapes |
| 2026-12-18 | Tool reference is one file, `docs/fio2/tools.md`, from `mix fio.tools`; CI runs `--check` in the dev-env job | Josh reviews the MCP surface regularly. design.md Docs row updated |
| 2026-12-18 | Activity events live in SQLite table `activity_events` (seq is the primary key); no jsonl mirror yet | Records the machine queries go in the database (custode storage doctrine) |
| 2026-12-18 | Every tool call appends one `tool_call` event from `Fio.Facility.Call`, synchronously; a failed append is logged and never fails the call | The tool has already run; failing it would misreport its effect. Facilities that write should later commit their record and its event in one transaction |
| 2026-12-18 | SQLite `journal_mode: :wal, synchronous: :full` | A reported write survives power loss (Codex review of PR 3) |
| 2026-12-18 | Activity broadcasts mean "changed"; the live page re-reads the tail in seq order | Concurrent appends can broadcast out of order (Codex review of PR 3) |
| 2026-12-18 | The screens have no sign-in yet: anyone who can reach the port sees the activity page. Host is checked on every path and the release binds loopback | Design settles phone sign-in as "a token per device, and it can wait"; must land before the node is reachable off the laptop (M3) |
| 2026-12-18 | `activity_tail` is admin only until scoped access can filter what an owner sees | Design: owners must not read other owners' work |
| 2026-12-18 | Fake-backend setup = `claude` and `codex` stand-ins first on PATH for the whole test suite (set in `config/test.exs` before the app starts, checked in `test_helper.exs`), recording calls and printing canned replies | No gen_agent dependency in A; B adds `GenAgent.Backends.Mock` on top |
| 2026-12-18 | Tests that call tools over MCP use a shared sandbox (not async) | Tool calls run in snodo executor tasks outside the test's process tree |
| 2026-12-18 | Release: `scripts/fio` builds when sources changed and runs `bin/fio start`; all state in `FIO_DATA_DIR` (default `~/.fio`): `fio.db`, `tokens.json`, `secret_key_base`, generated on first start | One command, nothing to set on the laptop; on a Sprite, point `FIO_DATA_DIR` at the persistent disk |
| 2026-12-18 | `rel/env.sh.eex` exports `PHX_SERVER=true` and `RELEASE_DISTRIBUTION=none` by default; migrations run at start in a release | The release is the server; no cookie-controlled BEAM channel beside loopback HTTP (Codex review of PR 4) |
| 2026-12-18 | `Fio.Repo.prepare!` sets WAL from one connection before the pool starts | On a fresh db the WAL switch needs a lock upgrade that SQLite never waits for, so pool connections raced and logged "database is locked" (#181) |
| 2026-12-18 | No `busy_timeout` custom pragma; `prepare!` treats a missing journal_mode as WAL, handles `file:` and in-memory URIs, raises a clear error on a locked file | Fresh Claude reviews: the pragma replaces exqlite's own busy handler, and SQLite does not run a busy handler for the WAL switch's lock upgrade anyway |
| 2026-12-18 | A release refuses to start if its data dir or `secret_key_base` is readable by group or other | Codex review of PR 4 |
| 2026-12-18 | Dev node name `laptop`; a release uses `FIO_NODE_NAME`, else the short host name | |
| 2026-12-18 | fio 1's untracked local files (data, dist, node_modules, fio.token, CLAUDE.md, editor caches) moved to `~/Code/github.com/joshrotenberg/fio-1-local-2026-12-18/` on the laptop | Not in git; kept so nothing was deleted |

## Next session needs to know

- Run `mix compile --force --warnings-as-errors` before every push, in
  every package. An incremental compile let a warning reach main in #181.

- A facility is one module: `use Fio.Facility`, `tool verb, ...` next to the
  function, list it in `config :fio, :facilities`. `Fio.Facility.Call` is the
  only place that checks access and shapes results; do not shape results in
  facilities. `test/support/sample_facility.ex` exercises every path.
- Test tools over the real endpoint with `use Fio.MCPCase` (`call_tool/3`,
  `list_tools/1`, `payload!/1`).
- Before a Sprite (M3): a private Sprite URL is reported to consume the
  `Authorization` header, which fio needs for its bearer token; use port
  forwarding or another route that keeps it, and add screen sign-in first.
  Build the release on the Sprite (Linux), not the laptop (macOS ARM64), and
  register `bin/fio start` as a service so it restarts after sleep.
- Every PR that changes a tool or schema regenerates `docs/fio2/tools.md` and
  has a "Tool surface" section in its body.

- Read `docs/fio2/README.md`, then `design.md`, then Brief A in `briefs.md`.
- Every PR gets a Codex review on its diff before it is marked ready. The
  leader merges.
