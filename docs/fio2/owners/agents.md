# Owner notes: agents

## Responsible for

- Package B (the Agents facility): gen_agent_server embedded in fio with the
  Claude and Codex backends, its operations as `agents_*` tools, kind and
  parent on every agent, the three access levels mapped onto its admin and
  runner roles, starter personas, `system_doctor` with the provider login
  check, job changes in Activity, and restart behaviour.
- The list of gen_agent_server workarounds for package C (below).

## In flight

| Slice | Branch | State |
|---|---|---|
| B1: embed gen_agent_server, personas from config, read tools | `fio2/b-agents` | draft PR |
| B2: write tools, kind and parent, idempotency | | not started |
| B3: `system_doctor`, provider login on the smoke page | | not started |
| B4: job changes in Activity, restart and lost jobs | | not started |

## Decisions

| Date | Decision | Why |
|---|---|---|

## Workarounds for package C

| What fio needed | What gen_agent_server has | What fio does instead |
|---|---|---|

## Next session needs to know

- Read `docs/fio2/README.md`, `design.md` (Agents section and Conventions),
  then Brief B in `briefs.md`.
- Every PR gets a Codex review on its diff before it is marked ready. The
  leader merges. GitHub Actions is blocked by billing, so record local check
  results in the PR body.
