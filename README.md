# fio

fio 2: one place for Josh's work with agents, as an Elixir and Phoenix
LiveView application. A running copy is a node. The design, briefs and
handoff are in [docs/fio2](docs/fio2/README.md); `design.md` there is the
source of truth for facilities, tool names and record shapes.

fio 1 (TypeScript) is parked unchanged on the `fio-1` branch.

## Run it

Toolchain: Elixir and Erlang/OTP as pinned in `.tool-versions`.

```bash
mix setup
mix phx.server
```

The node listens on http://localhost:4747 (`PORT` changes it).

## Checks

Every pull request passes the same five checks CI runs:

```bash
mix format --check-formatted
mix compile --warnings-as-errors
mix credo --strict
mix test
mix dialyzer
```

## Working on fio

- One slice per pull request, with tests. Tests use a fake backend and make
  no provider calls.
- Tool names and record shapes change in `docs/fio2/design.md` first.
- Owner sessions keep notes in `docs/fio2/owners/<name>.md`.
