# Owner notes: plugin

## Responsible for

- Package D: `mix fio.init`, the `fio` plugin for Claude Code and Codex
  (`plugin/`), the `fio-leader` and `fio-check` skills, `mix fio.check`, and
  the notes on local and remote nodes (README, "Make a session fio's
  leader").

## In flight

| Slice | Branch | State |
|---|---|---|
| D1: init, plugin, skills, check, notes | `fio2/plugin-d1` | #185, merged |
| D2: done-when verified after B2; skill test requires served tools; check requires `agents_run` | `fio2/plugin-d2` | #190, draft |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | The plugin connects with each client's native Streamable HTTP, not a stdio bridge. Claude Code uses `headersHelper`, Codex `http_headers_helper` (a string path; the object form is ignored) | Both verified against a dev node on 2026-12-18 (Claude Code 2.1.352, Codex 0.177.4). No VM boot per session, no bridge code to port. gen_agent_server needs its bridge because its default is a private stdio server; fio is always an HTTP node |
| 2026-12-18 | The token is never written into a plugin file. A generated POSIX `sh` helper (`plugin/bin/fio-auth-header` in each marketplace) holds only the token file's path and reads the token on every connect | Same rule as gen_agent_server init: no credential in marketplaces or client caches. Rotation needs only a client restart |
| 2026-12-18 | Token file: a node's `tokens.json` (its `admin` entry) or a file holding only the token. Must be mode 0600. Default `$FIO_DATA_DIR/tokens.json`, else `~/.fio/tokens.json` | Works for a local release with no flags, and for a remote node with a copied token |
| 2026-12-18 | Init calls `nodes_self` first and refuses a non-admin token; `--no-check` skips it | The leader seat is admin (design, Agents). A wrong URL or token fails at install, not in the first session |
| 2026-12-18 | Plain http only to loopback; a remote node needs https. No user info, query or fragment in the URL | The bearer token would otherwise cross the network in the clear, or land in a plugin file |
| 2026-12-18 | Plugin `fio`, marketplace `fio-local`, MCP server `fio`, user scope, marketplaces under `${XDG_DATA_HOME:-~/.local/share}/fio/marketplace/<client>` | Mirrors gen_agent_server init so the two can sit side by side |
| 2026-12-18 | The check command is two things: the `fio-check` skill (the session itself calls `nodes_self` and lists its catalog) and `mix fio.check` (same call from a shell, used by init) | "Confirms the session can reach the node" is only true from inside the session; the shell check catches URL and token mistakes before install |
| 2026-12-18 | The leader skill names the agents tools as design.md gives them (`agents_run`, `agents_job_wait`, ...), before B serves them. A test allows a skill to name only served tools or tools listed in design.md | The skill can be written now and fails its test if design and skill drift. It tells the session to use only what its catalog lists |
| 2026-12-18 | No warning about a hand-added `fio` MCP server | Codex's `mcp get` also reports plugin servers, so the check gave false positives. The README says to remove the hand-added one |
| 2026-12-18 | `read_token` (init) and the helper (every connect) use the same rules: an `"admin": "<token>"` pair on one line, else the whole file trimmed; token characters `[A-Za-z0-9._~+/=-]`. A test runs both on the same files and requires agreement | Fresh review: they disagreed on non-url-safe tokens and multi-line JSON, so init could pass and every connect fail |
| 2026-12-18 | The helper also refuses a token file others can read, on every connect | Fresh review: init checked the mode only once |
| 2026-12-18 | `--dry-run` does not call the node | A call writes an Activity event; a dry run changes nothing |
| 2026-12-18 | Skill test: a tool a skill names must be served, unless its facility is not served yet and design.md lists it (`owners_ask`, `tasks_start`, `policy_check` today) | Coordinator, after B2 merged: no planned names for facilities that exist |
| 2026-12-18 | `fio-check` and `mix fio.check` treat a missing `agents_run` as "cannot start agents", not any missing `agents_*` | Between B1 and B2 a node had agents read tools and could not start work |
| 2026-12-18 | The leader skill passes `parent: "leader"` to `agents_run` and lists its work with `agents_job_list` and `parent: "leader"` | B2 records kind and parent; this answers "what did I start" with one call |
| 2026-12-18 | Reviews by a fresh Claude reviewer while Codex usage is out (Josh, 2026-12-18) | |

## Backend agnostic

Josh, 2026-12-18 (design.md via PR 182): fio works with one backend only.

- The plugin and skills name no provider, and pick no reviewer or backend
  (see "Open items").
- `mix fio.init` installs into whichever outside clients are on PATH; one is
  enough. Which client holds the leader seat is unrelated to which backends
  the node runs.
- `fio-check` and `mix fio.check` report when no `agents_*` tools exist; they
  do not check providers. Backend availability belongs in `system_doctor`
  (package B).

## Open items

| Item | State |
|---|---|
| Standing rules (alternate providers, cross-provider review, other standing instructions) | Tied to Josh's Policy discussion (2026-12-18). The plugin hard-codes none. The seam is one section of the leader skill, "Standing rules": call `policy_check` when the node has `policy_*` tools, else no default rule, follow the user and ask. When Policy settles, only that section changes |

## Report back: what the skill had to explain that tools should make obvious

- Whether the node can run agents at all. Today a session only learns it by
  noticing no `agents_*` tools. `nodes_self` lists facilities, which helps;
  `system_doctor` should also say which backends are usable.
- Which persona or backend to use for writing and reviewing. The skill can
  only defer to `policy_check`; until Policy exists the session has to ask.
  `agents_persona_list` should also return each persona's backend.
- That `agents_job_wait` can return a still running job. The result should
  say so plainly (a `done: false` or a status the session cannot misread).
- What the leader itself started. There is no "jobs I started" view;
  `agents_job_list` filtered by parent (job lineage, package C) would let
  the leader report without keeping its own list.
- That the session holds the leader seat. `nodes_self` returns the access
  level; it could also say whether this caller holds the seat once the node
  records it (design, "The leader, outside or inside").

## Next session needs to know

- Read `docs/fio2/README.md`, `design.md`, Brief D in `briefs.md`.
- **Done when is met** (2026-12-18, main at 22f1ba0 plus D2): a fresh
  `claude -p "List fio's agents, then run a small task through fio: ask an
  agent to summarize in one sentence what a fio node is."` with only the
  plugin listed no agents and four personas, ran the task with `agents_run`
  as `claude-reviewer` with `parent: "leader"`, waited on job
  `job_b20a31096663` (completed, about 7 s) and reported the answer.
  `agents_job_list` shows the job with kind `task`, parent `leader`.
- Found while verifying, for the agents owner: `agents_job_list` with
  `view: "summary"` and a `parent` filter returns nothing, because summary
  entries carry no `agent` field, so `with_job_meta` finds no kind or parent
  (`lib/fio/agents.ex`, `job_list` and `with_job_meta`). The default full
  view works, and the skill uses it.
- Not verified with Codex as the outside client (Codex usage is out until
  next week). Its plugin install and MCP connection were verified in D1.
- GitHub Actions is blocked by billing; record local check results in each
  PR body.
