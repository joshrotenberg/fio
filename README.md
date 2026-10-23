# fio

A personal, development-focused agent: one conversation, status panels beside it, a capo on
one provider and subagents on any. It is a single point of entry for developing and managing a
handful of GitHub repositories, ideas, and research, from a phone, a tablet, or a desk.

## Principles

- **One conversation.** There is exactly one thread, kept on the server and continued from
  any device. No chat list, no "new chat". Context is managed, not discarded.
- **Panels show facts.** Environment, context, repos, and later connectors, outputs, changes,
  and subagents: counts, states, names, times. Panels are for looking, not talking.
- **Read freely, write with confirmation.** GitHub reads happen on their own. Every write
  (comment, label, PR, merge) is proposed in the chat and confirmed before it runs.
- **Providers are swappable.** One transport interface for streaming, tool use, and
  structured output. The capo runs on one provider; subagents can run on any.
- **No overclaiming.** fio reads repos, drafts, runs checks, and researches. It does not
  replace review or judgment.

See [docs/product.md](docs/product.md) for the differentiators and the open questions.

## What works now

- The chat: one conversation in SQLite, streamed replies, tool activity shown inline.
- Providers: Anthropic through the official SDK (with read-only GitHub tools), and `claude -p`
  for a Claude subscription without an API key (no tools; the capo gets a repo status
  snapshot in its system prompt instead).
- Panels: environment, context, and a repos dashboard (open PRs with check state, open issue
  counts, last push) from the GitHub GraphQL API.
- Layout: the chat fills a phone; at tablet width and up, panels sit in a column beside it.

The rest is in the issues.

## Stack

| Part      | Choice                                                                            |
| --------- | --------------------------------------------------------------------------------- |
| Client    | React 19, Vite 8, Tailwind 4, vite-plugin-pwa, react-markdown                     |
| Server    | Hono on Node 24, `node:sqlite`, TypeScript run directly by Node (no server build) |
| Shared    | zod schemas and types in `src/shared`                                             |
| Providers | `@anthropic-ai/sdk`; `claude -p` subprocess; OpenAI-compatible endpoints next     |
| Checks    | `tsc`, Biome, Vitest                                                              |

## Develop

```sh
npm install
npm run dev:server   # API on :8788 (API_PORT to change)
npm run dev:client   # Vite on :5174, proxies /api to :8788
npm run check        # tsc, biome, vitest
npm run build        # client into dist/; `npm start` serves it with the API
```

The server keeps its data in `data/` (or `FIO_DATA`):

| File            |                                                                   |
| --------------- | ----------------------------------------------------------------- |
| `fio.db`        | the conversation                                                  |
| `fio.token`     | the app's own key; with no token, auth is off                     |
| `github.token`  | GitHub token with repo scope; `gh auth token` is used when absent |
| `anthropic.key` | Anthropic API key; without it the capo uses `claude -p`           |

| Variable              | Default                                       |                                      |
| --------------------- | --------------------------------------------- | ------------------------------------ |
| `PORT`                | 8080                                          |                                      |
| `FIO_DATA`            | `./data`                                      | database and secrets                 |
| `FIO_TOKEN`           | contents of `fio.token`                       | required as `?k=`, cookie, or Bearer |
| `FIO_REPOS`           | `joshrotenberg/fio,joshrotenberg/parole`      | repos fio manages, comma-separated   |
| `FIO_CAPO_PROVIDER`   | `anthropic` if configured, else `claude-code` | the capo's provider                  |
| `FIO_ANTHROPIC_MODEL` | `claude-opus-5-5`                             | model for the Anthropic provider     |
| `FIO_CLAUDE_MODEL`    | `sonnet`                                      | model passed to `claude -p`          |
| `ANTHROPIC_API_KEY`   | contents of `anthropic.key`                   |                                      |
| `GITHUB_TOKEN`        | contents of `github.token`                    |                                      |

## Layout

```
src/shared     zod schemas and types used by both sides
src/server     Hono app, SQLite store, GitHub client, tools, prompts
  providers/   the transport interface (types.ts) and one file per provider
  agents/      the capo; subagents will live beside it as plain functions
src/client     React PWA: App shell, Chat, Panels
test           Vitest, with fakes for the provider and GitHub; no model calls
scripts        deploy.sh and install.sh for a Fly Sprite
```

## Deploy

The app runs on a [Sprite](https://docs.fly.io/sprites) as the `fio` service.

```sh
scripts/deploy.sh SPRITE_NAME
```

`deploy.sh` builds, uploads, and runs `scripts/install.sh` on the Sprite, which installs
production dependencies, stops the service, backs up `~/data/fio.db` (the ten newest backups
are kept), swaps in the new version, restarts, and rolls back if `/api/status` does not
answer within 30 seconds. Put `github.token` and, optionally, `anthropic.key` in `~/data` on
the Sprite before the first deploy; `fio.token` is created there on first install. `claude` is
preinstalled on Sprites; sign in once with `sprite console`. The deploy has not been run yet
from this repo.

## Checks

Actions minutes on this private repo are limited, so checks run locally: `lefthook.yml` runs
`npm run check` and `npm run build` before every push.
