# Owner notes: plugin

## Responsible for

- Package D: `mix fio.init`, the `fio` plugin for Claude Code and Codex
  (`plugin/`), the `fio-leader` and `fio-check` skills, `mix fio.check`, and
  the notes on local and remote nodes (README, "Make a session fio's
  leader").

## In flight

| Slice | Branch | State |
|---|---|---|
| D1: init, plugin, skills, check, notes | `fio2/plugin-d1` | draft PR |
| D2: verify "done when" once B's `agents_*` tools land; adjust skill names to what B ships | | waiting on B |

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
| 2026-12-18 | Reviews by a fresh Claude reviewer while Codex usage is out (Josh, 2026-12-18) | |

## Backend agnostic

Josh, 2026-12-18 (design.md via PR 182): fio works with one backend only.

- The plugin and skills name no provider. The leader skill says a review
  goes to a persona on another backend when the node has one, else a fresh
  session of the same backend, reported as such.
- `mix fio.init` installs into whichever outside clients are on PATH; one is
  enough. Which client holds the leader seat is unrelated to which backends
  the node runs.
- `fio-check` and `mix fio.check` report when no `agents_*` tools exist; they
  do not check providers. Backend availability belongs in `system_doctor`
  (package B).

## Report back: what the skill had to explain that tools should make obvious

- Whether the node can run agents at all. Today a session only learns it by
  noticing no `agents_*` tools. `nodes_self` lists facilities, which helps;
  `system_doctor` should also say which backends are usable.
- Which persona is a different backend. The skill tells the session to
  compare backends; `agents_persona_list` should return each persona's
  backend so this is one call.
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
- Verified on 2026-12-18 against a dev node: init installs into isolated
  `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, both clients list `nodes_self` and
  `activity_tail` from the plugin's server, and a fresh `claude -p "Check the
  fio connection."` with only the plugin reported node, access and tools. A
  fresh "list fio's agents and run a task" reported that the node has no
  agents tools and did not fall back to another agent runner.
- "Done when" (a fresh session lists agents and runs a task through fio)
  needs B. When B merges: rerun those two prompts, and make the skill test
  require that every tool the leader skill names is served.
- GitHub Actions is blocked by billing; record local check results in each
  PR body.
