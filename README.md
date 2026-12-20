# fio

fio 2: one place for Josh's work with agents, as an Elixir and Phoenix
LiveView application. A running copy is a node. The design, briefs and
handoff are in [docs/fio2](docs/fio2/README.md); `design.md` there is the
source of truth for facilities, tool names and record shapes.

fio 1 (TypeScript) is parked unchanged on the `fio-1` branch.

## Quick start

Toolchain: Elixir and Erlang/OTP as pinned in `.tool-versions`. git 2.40 or later (fio commits task worktrees for workers that cannot, with `--attr-source`), and `sqlite3` for `scripts/fio`'s start check.

As a release, the way the node runs day to day (builds when the sources
changed, then starts in the foreground):

```bash
scripts/fio
```

For development, with code reloading:

```bash
mix setup
mix phx.server
```

Either way the node is at http://localhost:4747: the live activity page at
`/`, MCP at `/mcp`.

| Setting | Release default | Notes |
|---|---|---|
| `FIO_DATA_DIR` | `~/.fio` | Database, MCP tokens and cookie secret (created 0700/0600). Dev uses `./data` |
| `FIO_NODE_NAME` | short host name | Dev uses `laptop`. Prefix of every record id |
| `PORT` | 4747 | |
| `FIO_BIND` | `127.0.0.1` | Set to `0.0.0.0` or `::` behind a proxy |
| `PHX_HOST` | unset (`http://localhost:PORT`) | Public name for a node behind a TLS proxy; the URL becomes `https://PHX_HOST` |
| `FIO_ALLOWED_HOSTS` | `localhost`, `127.0.0.1`, `[::1]` with the port | Comma list; entries without a port accept any port |
| `FIO_ALLOWED_ORIGINS` | none | Comma list of origins allowed to call `/mcp` |
| `SECRET_KEY_BASE`, `DATABASE_PATH` | generated / `FIO_DATA_DIR/fio.db` | Override only if needed |
| `RELEASE_DISTRIBUTION` | `none` | No Erlang distribution, so no cookie-controlled channel. Stop the node with Ctrl-C; `sname` brings back `bin/fio remote` and `stop` |

The data directory must be private to your user (0700, files 0600); the node
refuses to start otherwise.

`scripts/release-smoke` boots the built release from a copy outside the
checkout with a fresh data directory and checks the page, the vendored JS and
an MCP `nodes_self` call. CI runs it.

## Make a session fio's leader

An ordinary Claude Code or Codex session becomes the node's leader by
installing the `fio` plugin. It connects the session to the node's MCP
endpoint with the admin token and adds two skills: `fio-leader` (the leader
role: when to do work, hand it to an owner or start a task, and how to
follow it) and `fio-check` (confirm the connection and list what the session
can call). The source is in [plugin/](plugin).

With the node running (`scripts/fio`), from this checkout:

```bash
mix fio.init --dry-run
mix fio.init
```

Init calls `nodes_self` with the token first and refuses anything but the
admin token. It then writes a local marketplace per client under
`${XDG_DATA_HOME:-~/.local/share}/fio/marketplace/` and installs
`fio@fio-local` at user scope through each client's CLI. It configures
whichever of `claude` and `codex` it finds on PATH; `--host claude` or
`--host codex` picks one. Restart the client, then ask it to check the fio
connection. Rerun init after moving the checkout or changing the node.

The token never goes into a plugin file. The plugin runs a small header
helper on every connect, and the helper reads the token from the token
file. Rotating the token needs no reinstall, only a client restart.

`mix fio.check` makes the same call from a shell and lists the tools by
facility. Both tasks take `--url` and `--token-file`.

### Local node

The defaults fit a release on the laptop: `--url http://localhost:4747/mcp`
and `--token-file ~/.fio/tokens.json` (or `$FIO_DATA_DIR/tokens.json`). For
a dev node started with `mix phx.server`, pass `--token-file data/tokens.json`.

### Remote node

What changes when the node is on another machine, such as a Sprite:

| Item | Local | Remote |
|---|---|---|
| URL | `http://localhost:4747/mcp` | `https://<host>/mcp`. Init refuses plain http to anything but loopback |
| Token file | The node's `tokens.json` | A copy of the remote node's admin token in a local file, mode 0600, for example `~/.config/fio/<node>-token` holding only the token |
| Host check | Loopback names are allowed by default | Set `PHX_HOST` or `FIO_ALLOWED_HOSTS` on the node to the name the session uses, or the node answers 403 |
| Authorization header | Reaches the node | A proxy in front of the node must pass `Authorization` through. A private Sprite URL is reported to consume it: use port forwarding instead, which makes the node local again |
| Screens | No sign-in | Add screen sign-in before the port is reachable (see `docs/fio2/owners/fio-core.md`) |

```bash
mix fio.init --url https://fio.example.net/mcp --token-file ~/.config/fio/sprite-token
```

### Remove

```bash
claude plugin uninstall fio@fio-local --scope user
claude plugin marketplace remove fio-local
codex plugin remove fio@fio-local
codex plugin marketplace remove fio-local
```

If you added the node by hand before (`claude mcp add ... fio`), remove that
server with `claude mcp remove fio` so the tools are not listed twice.

### Without the plugin

Any MCP client can call the node at `/mcp` with a bearer token. On first
start the node writes one token per access level (admin, scoped, runner) to
`data/tokens.json` (dev) or `~/.fio/tokens.json` (release), mode 0600.
`FIO_ADMIN_TOKEN`, `FIO_SCOPED_TOKEN` and `FIO_RUNNER_TOKEN` override it.
The tools, their access levels and schemas are listed in
[docs/fio2/tools.md](docs/fio2/tools.md), generated by `mix fio.tools`.

Requests must name `localhost`, `127.0.0.1` or `[::1]` with the node's port
in `Host`, and send no `Origin` unless it is listed in `FIO_ALLOWED_ORIGINS`.
`FIO_ALLOWED_HOSTS` replaces the host list for a node behind a proxy.

## Add a facility

A facility is one module. Declare each tool next to the function it calls,
then add the module to `config :fio, :facilities`:

```elixir
defmodule Fio.Notes do
  use Fio.Facility, name: "notes", errors: [:not_found]

  tool :get,
    description: "One note by id.",
    access: [:admin, :scoped],
    input: %{"type" => "object", "properties" => %{"id" => %{"type" => "string"}}, "required" => ["id"]},
    output: %{"id" => %{"type" => "string"}, "text" => %{"type" => "string"}}

  def get(%{"id" => id}) do
    case Fio.Notes.Store.get(id) do
      nil -> {:error, :not_found, "no note #{id}"}
      text -> {:ok, %{"id" => id, "text" => text}}
    end
  end
end
```

`notes_get` is then served over MCP to admin and scoped tokens, with the
shared result and error shapes. Run `mix fio.tools` to update the reference.
See `Fio.Facility` for every option.

## Documentation

- [docs/fio2/README.md](docs/fio2/README.md): the handoff and build plan.
- [docs/fio2/design.md](docs/fio2/design.md): facilities, tool names and record shapes (the source of truth).
- [docs/fio2/tools.md](docs/fio2/tools.md): the MCP tool reference, generated by `mix fio.tools`.

## Development

Every pull request passes the gates CI runs:

```bash
mix quality          # hex.audit, unused deps, format, compile --force -Werror, credo --strict, test -Werror
mix quality.types    # mix fio.tools --check, then Dialyzer
scripts/release-smoke
```

`mix quality` compiles with `--force` because an incremental compile skips
files it already built and can hide their warnings.

- One slice per pull request, with tests. Tests use a fake backend and make
  no provider calls.
- Tool names and record shapes change in `docs/fio2/design.md` first.
- Owner sessions keep notes in `docs/fio2/owners/<name>.md`.
- Conventional Commits for every commit subject; see [AGENTS.md](AGENTS.md).

## License

MIT. See [LICENSE](LICENSE).
