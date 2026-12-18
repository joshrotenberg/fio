# Owner notes: fio-core

## Responsible for

- Package A (the skeleton): the Phoenix app, node identity, the facility
  template, the generated MCP endpoint and its tokens, the result and error
  shapes, minimal Activity, the fake-backend test setup, CI, and the release.
- After A: the conventions in `design.md` and the Activity facility.

## In flight

| Slice | Branch | State |
|---|---|---|
| PR 1: fresh tree, Phoenix app, CI | `fio2/a-skeleton` | open |
| PR 2: node identity, facility template, MCP endpoint, `nodes_self`, tool reference | `fio2/a-template` | next |
| PR 3: Activity, fake-backend test setup, live tail page | `fio2/a-activity` | planned |
| PR 4: one-command laptop release | `fio2/a-release` | planned |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | fio 1 parked at `fio-1` (origin/main at f2623d1) | Brief A step 1 |
| 2026-12-18 | Elixir 1.20.5, OTP 29.2, Phoenix 1.8.19, LiveView 1.2, pinned in `.tool-versions` | Latest stable on 2026-12-18 |
| 2026-12-18 | Default port 4747 | Keeps clear of 4000 (other Phoenix apps) and 4790 (gen_agent_server) |
| 2026-12-18 | No Node and no asset pipeline: daisyUI 5 and Tailwind 4 browser build from CDN, Phoenix and LiveView JS served from the hex packages | Ported from custode's `lib/custode_web/layouts.ex` |
| 2026-12-18 | fio 1's untracked local files (data, dist, node_modules, fio.token, CLAUDE.md, editor caches) moved to `~/Code/github.com/joshrotenberg/fio-1-local-2026-12-18/` on the laptop | Not in git; kept so nothing was deleted |

## Next session needs to know

- Read `docs/fio2/README.md`, then `design.md`, then Brief A in `briefs.md`.
- Every PR gets a Codex review on its diff before it is marked ready. The
  leader merges.
