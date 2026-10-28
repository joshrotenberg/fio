<p align="center"><img src="public/brand/fio-lockup-color.svg" alt="fio" width="220"></p>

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

## Docs

What fio does, one file per area. A feature adds its description to its area's file.
- [Chat](docs/chat.md): the conversation, replies, reactions, attachments, providers.
- [GitHub](docs/github.md): reads, writes proposed from the chat, the repo list.
- [Dashboard](docs/dashboard.md): panels, the running build, workers, layout, Changes.
- [Configuration](docs/configuration.md): data files, providers, environment variables.
- [Jobs and workers](docs/jobs.md): the job queue, workers, worktrees, and job kinds.
- [Records and memory](docs/records.md): notes, research documents, reports, repo profiles, search.
- [Places](docs/places.md): where jobs run, the Mac or a Sprite.
- [Watch](docs/watch.md): the loop that turns repo state into work.
- [Tasks](docs/tasks.md): babashka tasks for common operations.
- [Deploy to a Sprite](docs/deploy.md): the capo on a Sprite, and deploys after merges settle.
- [Release pull requests](docs/releases.md): detection, checks, and merges of release PRs.
- [Dependency pull requests](docs/dependencies.md): Dependabot and Renovate PRs.

Design notes: [product](docs/product.md), [architecture](docs/architecture.md),
[worker protocol](docs/worker-protocol.md), [research](docs/research.md).

The rest is in the issues.

## Stack

| Part      | Choice                                                                            |
| --------- | --------------------------------------------------------------------------------- |
| Client    | React 19, Vite 8, Tailwind 4, vite-plugin-pwa, react-markdown                     |
| Server    | Hono on Node 24, `node:sqlite`, TypeScript run directly by Node (no server build) |
| Shared    | zod schemas and types in `src/shared`                                             |
| Providers | `@anthropic-ai/sdk`; `claude -p` subprocess; OpenAI-compatible chat over `fetch`  |
| Checks    | `tsc`, Biome, Vitest                                                              |

## Run locally

This is the first-class target: fio runs on the Mac as a normal process, where the repos,
the `gh` login, the toolchains, and the Claude login already are.

```sh
npm install
npm run build
npm start            # API and app on :8080, data in ./data
```

For development, two processes with hot reload:

```sh
npm run dev:server   # API on :8788 (API_PORT to change)
npm run dev:client   # Vite on :5174, proxies /api to the API
npm run check        # tsc, biome, vitest
```

To use it from the phone, keep it private: put the Mac on Tailscale and open the app at the
Mac's tailnet name, or run `tailscale serve 8080` for HTTPS, which the PWA and its service
worker want. No public URL and no app token are needed on the tailnet. The app is only up
while the Mac is awake; a Mac mini or `caffeinate` fixes that.

Data files, providers, and every environment variable are in
[docs/configuration.md](docs/configuration.md).

## Layout

```
src/shared     zod schemas and types used by both sides
src/server     Hono app, SQLite store, GitHub client, tools, prompts
  providers/   the transport interface (types.ts) and one file per provider
  agents/      the capo; subagents will live beside it as plain functions
  runner/      the Runner interface, LocalRunner, and the Runners registry
src/client     React PWA: App shell, Chat, Panels
src/worker     the worker loop and the job kinds (shell, claude-code, subagent)
test           Vitest, with fakes for the provider and GitHub; no model calls
e2e            the screenshot server, its fixture, and the Playwright screens
skills         work-style rules every agent job gets
scripts        deploy.sh and install.sh for a Fly Sprite
bb.edn         babashka tasks for develop, deploy, observe, data, and auth
```

## Checks

Actions minutes on this private repo are limited, so checks run locally: `lefthook.yml` runs
`npm run check` and `npm run build` before every push.

## Screenshots

`docs/screenshots` holds the dashboard drawn from fixed data, so a PR can show what a change
does to it and a design review can run again later. `bb screenshots` builds the client, starts
`e2e/server.ts` (the real server on a temporary database seeded from `e2e/fixture.ts`, a fixture
GitHub, no model calls, the clock at 2026-10-24 15:00 UTC), and rewrites only the images that
changed. `bb screenshots-check` reports differences without writing. Both install Playwright's
Chromium first when it is missing.

There is one folder per size: `phone` and `phone-dark` (390x844), `tablet` (820x1180), and
`desktop` (1440x900, chat open). Each has `home`, then `home-1`, `home-2`, ... one screen at a
time down the dashboard (it scrolls inside `main`, so a full-page capture would show one
screen), `chat`, `filter-<kind>` for each kind chip, and `filter-repo` for one repo. When the
dashboard gets shorter, delete the folder and retake it, since an unused `home-N` is not
removed.
