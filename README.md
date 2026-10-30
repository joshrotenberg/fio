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

## What works now

- The chat: one conversation in SQLite, streamed replies, tool activity shown inline, and a
  reply of several short paragraphs shown as one bubble per paragraph.
- Failed chat turns show a compact error row with Retry. Retry resends the original text,
  attachments, reply, and dashboard context. Consecutive identical failed attempts for the
  same message collapse into one row with a count; partial replies stay visible. Error text
  remains in the conversation for the capo on its next turn.
- Replies: the Reply action on a bubble (on hover, always shown on touch) quotes that message
  as a small line above the new one, and the capo sees the quoted text with the reply.
- Reactions: a thumbs up beside Reply on the last bubble of a capo reply, stored per message
  (`POST /api/messages/:id/reaction` with `{"reaction": "+1"}`, or `null` to clear). The capo
  sees a note ahead of a reply that has one, as feedback.
- Attachments: the paperclip in the composer accepts up to four images or UTF-8 text files,
  including messages with no text. Remove a preview before sending, or open a thumbnail or
  file chip in the conversation. PNG, JPEG, GIF, and WebP images are limited to 5 MiB each;
  text and source files to 256 KiB each. Uploads stay under `data/uploads` (`FIO_DATA/uploads`
  when configured), with attachment references in SQLite. Uploads and downloads use the app's
  authentication. Anthropic receives image and document blocks, OpenAI-compatible endpoints
  receive image data URLs and named text blocks, and Claude Code receives images on JSON stdin
  and text documents in its transcript. Image support depends on the selected model. Removing
  a preview does not delete the uploaded file; uploads are kept until removed from disk.
- Providers: Anthropic through the official SDK (with GitHub tools), and `claude -p`
  for a Claude subscription without an API key (no tools; the capo gets a repo status
  snapshot in its system prompt instead), and any OpenAI-compatible endpoint: OpenAI itself,
  or a local model server (Ollama, LM Studio, vLLM), with the same tools.
- GitHub writes from the chat: file an issue, comment, add or remove labels, close an issue,
  open a pull request, merge one. Each tool call only records a proposal and shows a card;
  Confirm runs the write and notes the result in the conversation, Dismiss records the
  decline. A merge proposal pins the head it was made against, so GitHub refuses it if the
  branch moved. Merges read the PR's mergeability fresh first, in the chat and in the watch
  loop: a PR that conflicts or that GitHub has not computed yet never reaches the merge call.
  In the watch loop a conflict queues `resolve_conflicts` instead of counting as a failed
  attempt, a moved head retires the merge proposal, and the GitHub status and message of a
  failed attempt show on the Watch card and in `list_work`.
- Stale Needs you items retire on their own. Every watch tick, and a dashboard read at most
  once a minute, looks up the issues and PRs behind open job questions, writes waiting for
  confirmation, and failed writes in one GraphQL query. A question whose target closed gets
  the answer `(closed)` or `(closed: merged)`; a waiting merge, mark ready, or close on a
  closed target is dismissed, while a comment or label stays; a failed write is dismissed.
  The server log names what each sweep retired, and the health line shows "N retired".
- The dashboard's actions from the chat: confirm or dismiss a pending card by id ("yes, file
  it"; a card is never confirmed in the reply that proposed it), answer a job's attention item,
  cancel or retry a job (both behind a card; a retry may move to the other harness or another
  profile), run the watch loop or show its plan, and read `health` (the capo-side checks of
  `bb health`), the workers, a job's event stream, and jobs and tokens by harness and model
  for a month.
- Deeper GitHub reads from the chat: a PR's diff (whole or one file, capped), its reviews and
  line comments beside fio's own verdicts per head, check runs and statuses on a ref beside
  fio's own check results with the failing output, a file or directory at a ref, code search,
  issue and PR conversation comments, closed issues and text search in `list_issues`, and
  commits, releases, and tags.
- The repo list from the chat: `add_repo` and `remove_repo` propose a card the same way, and
  the change lands in the `repos` table on confirm. `FIO_REPOS` seeds the table the first time
  the database is created; after that the table is the list. A worker reads the list when it
  starts, so a running worker picks up an added repo on its next restart.
- The running build: the Environment panel shows the commit the capo runs (linked), when it
  was deployed and from which PR, when the process started, and how many commits `main` has
  past it, from GitHub's compare API, checked once a minute. The header shows the short
  commit, the capo's system prompt has the same line, and the Jobs panel shows each worker's
  commit. `scripts/deploy.sh` writes `build.json` (commit, time, `FIO_DEPLOY_PR`) into the
  build; a checkout run with `npm start` uses `git rev-parse HEAD`; with neither it is unknown.
- Panels: environment, context, and a repos dashboard (open PRs with check state, open issue
  counts, last push) from the GitHub GraphQL API. Changes keeps PRs and commits referenced in
  the conversation or reported by workers, grouped by status with links and check results.
- Connectors and Outputs: dashboard details show GitHub login and reported token scopes,
  provider configuration and observed calls, and downloads of files under `data/outputs`.
  Both panels fit the phone and desktop dashboard.
- Workers: the worker count opens an inline section on wide screens and a sheet on phones.
  It shows identity, state, current jobs and progress, capabilities, checkout usage, and recent
  results and self-updates. Job links open reports and events. Restart when idle stops new
  assignments and waits for running work before restarting. The capo reads the same facts
  with `list_workers`. Older workers show unknown observations and need an upgrade for restart
  requests.
- Dashboard discussions: an item's leading icon opens chat and starts a turn about it. A
  quoted snapshot keeps the item's context and links in the conversation.
- Layout: the chat fills a phone, with panels in a sheet. Tablets use one panel column;
  desktops put Environment and Context on the left, and Repos, Records, Changes, Watch, and
  Jobs on the right. Each desktop sidebar scrolls independently of the chat.

The rest is in the issues.

Changes recognizes GitHub PR and commit URLs, `owner/name#123` PR references, and
`owner/name@abcdef1` commit references. Number references that resolve to issues are excluded.
PR numbers must be between 1 and 2147483647, GitHub's GraphQL integer limit.
It also captures PR-specific tool calls and worker reports, including PR and commit artifacts.
References persist in SQLite, including after a PR is merged or closed; existing messages and
reports are indexed on startup. The panel polls with the other panels, shares a one-minute
GitHub cache, and has a refresh button. If GitHub is unavailable, it keeps the stored state and
shows the refresh error. Missing PRs, repositories, and commits do not count as refresh
errors. References that have never resolved show as a muted unresolved count, and every
refresh retries them so private repositories and commits pushed later can recover.
`GET /api/changes` returns `changes`, `fetched_at`, and `error`;
`?refresh=1` skips the cache. `created_by` records the source: `fio` for worker output, including reviews, and
`human` for conversation references.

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

The server keeps its data in `data/` (or `FIO_DATA`):

| File            |                                                                   |
| --------------- | ----------------------------------------------------------------- |
| `fio.db`        | the conversation, the repo list, jobs, records, and research      |
| `fio.token`     | the app's own key; with no token, auth is off                     |
| `github.token`  | GitHub token with repo scope; `gh auth token` is used when absent |
| `anthropic.key` | Anthropic API key; without it the capo uses `claude -p`           |
| `openai.key`    | OpenAI API key; enables the `openai` provider                     |

`FIO_CAPO_PROVIDER` is one of `anthropic`, `claude-code`, `openai`, or `local`. The `local`
provider is configured when both `FIO_LOCAL_URL` (for Ollama, `http://localhost:11434/v1`)
and `FIO_LOCAL_MODEL` are set; it sends no key.

Every external dependency comes from configuration with local defaults, read once at
startup, so the same build runs locally and on a Sprite.

| Variable              | Default                                       |                                      |
| --------------------- | --------------------------------------------- | ------------------------------------ |
| `PORT`                | 8080                                          |                                      |
| `FIO_DATA`            | `./data`                                      | database and secrets                 |
| `FIO_TOKEN`           | contents of `fio.token`                       | required as `?k=`, cookie, or Bearer |
| `FIO_REPOS`           | `joshrotenberg/fio,joshrotenberg/parole`      | seeds the repo list, comma-separated |
| `FIO_CAPO_PROVIDER`   | `anthropic` if configured, else `claude-code` | the capo's provider                  |
| `FIO_ANTHROPIC_MODEL` | `claude-opus-5-5`                             | model for the Anthropic provider     |
| `FIO_CLAUDE_MODEL`    | `sonnet`                                      | model passed to `claude -p`          |
| `FIO_OPENAI_MODEL`    | `gpt-5`                                       | model for the OpenAI provider        |
| `FIO_OPENAI_URL`      | `https://api.openai.com/v1`                   | base URL for the OpenAI provider     |
| `FIO_LOCAL_URL`       | none                                          | `local` provider, with the model     |
| `FIO_LOCAL_MODEL`     | none                                          | model on the local server            |
| `ANTHROPIC_API_KEY`   | contents of `anthropic.key`                   |                                      |
| `OPENAI_API_KEY`      | contents of `openai.key`                      |                                      |
| `GITHUB_TOKEN`        | contents of `github.token`                    |                                      |

## Jobs and workers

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
`FIO_WORKER_JOBS` (default 2), plus any optional worker setting set in the installing shell
(`FIO_LANE_TOKENS`, `FIO_WORKER_ID`, `FIO_REPOS` and the other `FIO_LANE_*`, `FIO_CLAUDE_*`
and `FIO_CODEX_*` settings). It also saves the installing shell's `PATH`, the resolved Node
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

## Records and memory

Everything fio keeps is one table with a full-text index: notes it writes (`write_note`, also
saved as Markdown under `data/outputs/notes`), the current revision of each research document,
every job's report, the conversation's messages, and summaries. The capo searches it as a tool,
and before each turn the person's message is searched so related records land in the prompt.
Each turn the capo sees the newest `FIO_CONTEXT_BUDGET` estimated tokens of the conversation
(default 60000); the Context panel and the health line show the conversation's size against it.
When the conversation outgrows the budget, a summary of the earlier part is kept as a record and
shown to the capo; it is refreshed after every `FIO_SUMMARIZE_EVERY` (default 20) newly dropped
messages. The Records panel has a search box; `bb search <words>` and `bb notes`
do the same.

Each managed repo has a profile (`src/server/repoprofile.ts`): Markdown with the sections
Commands, Conventions, Hot files, Gotchas, and Toolchain, kept to about 60 lines. The first
time a job, a turn, or a read needs one, a cheap-tier pass (the `repo_profile` profile) seeds
it from the repo's settings, README, CLAUDE.md or AGENTS.md, manifests, CI workflows, and the
last 20 merged PRs. After a job finishes, another pass reads the report's decisions, blockers,
and attention and adds what a later job would need; each gotcha names the job it came from.
Hot files are counted from data: the files in the PRs the dashboard saw over 60 days and in
PRs that needed a conflict resolution, recounted at most every six hours. Every change is a
revision with its source and job id. A write through `PUT /api/profiles/:owner/:name` with
the default source `hand` marks its new lines as the person's; learned changes and lane rolls
never drop them. A claude-code or codex job gets its repo's profile ahead of its task when a
worker claims it, after the `skills/` rules. The capo's prompt has the profile of each managed
repo the message names, and `get_repo_profile` reads any of them with recent revisions.
`GET /api/profiles` lists them, `GET /api/profiles/:owner/:name` returns one with its
revisions, and the current text is a `profile` record for search. The learning queue is in
memory, so passes queued when the server stops are not run; a missing seed is queued again on
the next use.

Research is one document per question ([docs/research.md](docs/research.md)): a stable name,
a status (`open`, `answered`, `superseded`), links to issues and PRs, and a revision history.
`write_note` with `kind: "research"` creates a document, or adds a revision when the name
exists; the title is the question. Only the current revision is in the records index, so
search and retrieval see one entry per question. Issue and PR references in a revision join
its links. `list_research`, `get_research`, `set_research_status`, and `link_research` are
the capo's tools; `GET /api/research` (with `status`, `project`, and `q`) and
`GET /api/research/:name` (with every revision) serve the same. Each document is mirrored as
`data/outputs/research/<name>.md` (a header with the question, status, links, and revision
list, then the current text) and `data/outputs/research/<name>/<n>.md` per revision. Research
records written before documents existed become documents with one revision each on startup.

`start_research` runs a research job: a new question, a `follow_up` on a document by name, or
a name alone to run its question again. Mode `write-up` runs on a subagent, `read` and
`prototype` on claude-code or codex in a worktree of `repo`; the profile is `research` (mid at
medium) unless the input overrides it. The job's write-up becomes the document's next
revision when it finishes, and its PRs join the links; a job that ends without one leaves the
document as it was. A write-up or a read within the default budget (30 minutes, 500000 tokens)
starts at once; a prototype or a bigger budget proposes a card and is queued on Confirm. The
worker stops a job at its budget's minutes; the token figure is given to the agent as a limit,
not metered. A research job never pushes, and `sprites: true` is refused until throwaway
Sprites exist.

Home has a Research section (and a Research filter): open questions first, then answered
ones, with a search box over the question and current text; superseded documents only show
up in a search. A document opens to its current revision, its links, and its revisions, any
of which can be read. Its follow-up box starts a write-up, or a read in one of the repos,
through `POST /api/research/:name/follow-up`; an empty box runs the question again. A
prototype or a bigger budget is refused there with the reason and asked for in the chat
instead. `GET /api/research/:name` includes the queued or running job on the document, and
the follow-up box gives way to it while it runs. Promotion is not built yet.

Tags share one vocabulary across records, conversation messages, jobs, watch work and proposals,
pending actions, and mirrored GitHub issues and PRs. Existing rows are indexed on startup once;
SQLite captures subsequent writes durably. Deterministic tags use namespaces: `repo:owner/name`,
`kind:research`, `harness:codex`, `tier:cheap`, `model:...`, `label:...`, `file:src/server/tags.ts`,
and `dir:src/server`. Workers collect changed paths before releasing a job's worktree. Manual
tags survive automatic updates. Record APIs expose canonical tags; the legacy `records.tags`
column retains tags supplied by the caller.

A background topic subagent processes one item at a time with the `tag_topics` cheap/low
profile. It sees the existing vocabulary, including aliases and descriptions, before adding
new topics. `FIO_TAG_MODEL` overrides the classifier model on the capo's provider. Providers
with a tier map use its cheap model; OpenAI-compatible and local endpoints otherwise use
their configured model, so set `FIO_TAG_MODEL` to select a cheaper classifier there. Calls
have a 30-second timeout and three persisted attempts with backoff. Failures leave writes
and chat available; `list_tags` reports pending work and errors, and `retry_tagging` retries
after a provider problem is fixed. A response for an older revision is discarded.

The home filter bar selects tags alongside repo and kind. An item chip opens its tag view:
canonical description, aliases, weighted neighbors, and stored items grouped by kind. Exact
queries require every selected tag. Expansion includes items up to three graph hops away,
ranked by direct tag matches, edge weight, and recency. Co-occurrence weights count distinct
shared items, and explicit relations such as `elixir` under `beam` add edges in both query
directions. The graph is computed from current assignments so updates, deletes, and merges
do not leave stale counts. GitHub mirrors retain items after they leave the dashboard.

The capo has `search_by_tags(tags, expand)`, `list_tags`, `tag_item`, `merge_tags`, `rename_tag`,
`describe_tag`, and `relate_tags`. Merges retain the old names as aliases; model suggestions
appear in `list_tags` and do not merge tags automatically. Retrieval before each chat turn
combines full-text results with graph results for tags or aliases mentioned in the message.
`GET /api/tags?tags=sprites,elixir&expand=1` returns the vocabulary, neighbors, ranked items,
and pending/error counts. The `tags` parameter also accepts a JSON array for names containing
commas. Item keys have the form `record:<id>`, `message:<id>`, `job:<id>`, `work:<id>`,
`action:<id>`, `issue:owner/name#N`, or `pr:owner/name#N`.

Outputs lists regular files under `data/outputs`, including Markdown saved by `write_note` and
the research mirror, with their relative path, size, update time, and download link. `GET
/api/outputs` returns `outputs` and `error`; each file has `path`, `bytes`, `updated_at`, and
`download_url`. Downloads use the app's existing authentication and cannot follow symlinks or
leave that directory. An absent directory is an empty list. The panel refreshes with the
dashboard.

Connectors reads `GET /api/status`. GitHub identity and scopes are cached for one minute;
`?refresh=1` refreshes them. Scopes are shown as not reported when GitHub omits the OAuth
scope header, including for fine-grained tokens. Provider `last_call_at`, `last_latency_ms`,
and `last_error` describe the latest completed call made by this process, including streams
and structured requests. A successful call clears its error. Observations reset on restart;
configuration alone does not indicate reachability, and no model calls are made to probe it.

## Places

The Mac is a worker, not the host: it connects out to the capo and holds a long-poll open,
which is also its heartbeat; a busy worker checks in every 30 seconds without taking work, and
a quiet job pulses so a long think is not mistaken for a dead worker. Placement is local
first: a Sprite worker leaves a job that a live local worker could run until it has waited
`FIO_PLACEMENT_PATIENCE` seconds (default 120); jobs with `needs.isolation` go only to Sprites.

Sprite workers run the same code as a service: prepare a Sprite with
`scripts/provision-worker.sh`, then `FIO_URL=<capo> FIO_TOKEN=<token> bb deploy-worker` (or
`scripts/deploy-worker.sh NAME`). A Sprite sleeps when idle and its worker stops polling, so
the capo wakes it: list the names in `FIO_SPRITE_WORKERS`, and when queued work waits that no
live worker can take, the capo runs `sprite exec -s NAME -- true`, at most once per
`FIO_SPRITE_WAKE_MINUTES` (default 5) per Sprite. `bb workers` shows workers, liveness, and
Sprites.

## Watch

Every `FIO_WATCH_MINUTES` (default 10; 0 turns it off) the capo looks at the managed repos and
turns their state into work: failing checks, conflicts, PRs to review or merge, issues with no
PR. `src/server/decide.ts` decides per item whether to act, ask, or skip, with a reason; acts
become agent jobs, asks become proposals in Needs you with Approve and Dismiss
buttons (issue proposals are capped at three open per repo; PR lifecycle asks are always
recorded). Needs you cards share a persisted decision snapshot with `list_work` and the capo:
identity, kind, size or labels, current-head checks and reviews, mergeability, age, linked work,
recent jobs, related releases, a plain-language reason, and the effects of Approve and Dismiss.
Facts expand under Decision details. Only open proposals expose approval guidance. The capo
prompt includes a compact summary, reason, and recommendation; `list_work` provides the full
evidence and choice effects. Snapshots refresh on each tick; unavailable facts are identified,
and recommendations only use evidence from the current head. If a later decision would act
or skip, an open proposal keeps its confirmation reason while its facts refresh. Dismiss holds
that action for a week. Skips are noted for a day. A pull request walks a lifecycle: conflicts and
failing checks first; with no CI, a `check`
job runs the repo's own checks on the head (detected from its files) and records pass or
fail; then a review of the current head by the other harness (the one that did not build it,
from the "Built by fio" line in the body), then changes the review asked for, then marking it
ready, then merging. Ready and merge are direct GitHub calls by the capo, re-checked against
the last look and recorded as actions, not agent jobs. fio records check results and review
verdicts itself, since one account cannot approve its own PR. `bb watch
dry` prints the plan without recording anything; `bb watch` runs a tick; `bb approve <id>`
approves a proposal. Conflicts start with a `plain_merge` job, no model: it merges the
default branch into the PR's branch with rerere on in the worker's base clones (worktrees
share the recorded resolutions) and the `union` driver where `.gitattributes` names it (fio
names `README.md` and `docs/*.md`), runs the repo's check, and pushes when it passes, which
also records that check for the new head. The push is leased on the head the job started
from, so a branch that moved meanwhile (even to an ancestor of the merge) is left alone and
the work is planned again. Watch picks a plain merge only when a live worker that runs
`plain_merge` also declares the repo and the `gh` credential. A merge that still conflicts, a failing check, or
a failed job hands the work to an agent with what the merge found; each head gets one plain
merge. When the new head is a merge on top of the reviewed head and the PR's own changes
against the default branch match before and after (from GitHub's compare API, hunk line
numbers aside), the approval carries to the new head and the watch log records the carry
instead of queuing `review_pr`. Jobs run with a hermetic context:
approves a proposal. A job that finishes, done or failed, starts a pass for its repo 30
seconds later on a fresh dashboard, so a PR takes its next step without waiting for the
timer; finishes inside those 30 seconds share one pass, and passes run one after another. A
pass queues at most one act per issue or PR at a time, and at most `FIO_REPO_ACTS` (default
2) cold jobs queued or running per repo. Active retries also hold their target. An
implementation waits while any of its `area/` labels is held by an open PR or a queued or
running implementation in the same repo, including a resident lane item. An open PR holds
its own `area/` labels and those of the issues that link to it, since fio's PRs carry no
labels. Issues without an area label use the target and repo limits. Approving a proposal
whose target has an active job, or whose area is held, keeps it proposed with the reason
(`waiting: area/ui held by #9`) in the Watch panel; Go again once it is free. Each work row and the job it queues record which
pass queued it (`timer`, `request`, `chat`, or `after job <id>`), shown in the Watch panel
and In flight.

Each repo has rules, stored in the `repo_settings` table and changed from the gear beside the
repo in the Repos section (or `GET`/`PUT`/`DELETE /api/repos/:owner/:name/settings`, or
`set_repo_setting` from the chat behind a card). Each step (implement, check, review, address
review, fix checks, resolve conflicts, mark ready, merge) is act, ask, or off. A private repo
acts on all of them by default, implementing only p1 issues sized small or medium unattended;
a public repo asks on implement, address, fix, conflicts, and merge. Merge `auto` (the
private default) turns on GitHub auto-merge when the repo allows it and its base branch
requires status checks, and otherwise merges directly once checked and approved; fio's own
repo always merges directly so the deploy follows. The merge method (the repo's allowed one,
squash first), branch deletion, the harness for agent work, and the large diff threshold (800
lines) are settings too. Contributor work, changes to CI, secrets, deploy or install files,
changes to fio's own rules, a step that failed before, and releases ask whatever the settings
say. A change applies on the next tick, which re-decides proposals it turns into acts or
skips, and is logged in the Watch panel and as a record.

Jobs run with a hermetic context:
a rebuilt environment from a short allowlist (`FIO_JOB_*` variables pass through without the
prefix), no user or local settings, only the repo's project settings (`FIO_CLAUDE_SETTINGS`).

## Tasks

Common operations are [babashka](https://babashka.org) tasks in `bb.edn`; `bb tasks` lists
them. `TARGET=local` (the default) talks to `http://localhost:8080` with the token in
`data/fio.token`; `TARGET=sprite` talks to the Sprite named by `SPRITE` (default `fio`) with
the token in `./fio.token`. `FIO_URL` overrides the base URL.

```sh
bb start                 # build and serve locally
bb status                # capo, providers, GitHub login, message count
bb repos                 # the repos dashboard; `bb repos refresh` skips the cache
bb messages 30           # the last 30 messages
bb chat "what is open in parole?"
bb worker                # a worker on this machine
bb jobs                  # the queue and the workers
bb enqueue shell joshrotenberg/fio '{"command":"npm test"}'
bb health                # one line per check on whether fio is working; exits 1 on a failure
bb snapshot              # consistent copy of the database into snapshots/
TARGET=sprite bb deploy  # build, upload, install with backup and rollback
TARGET=sprite bb logs 200
```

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

## Deploy to a Sprite

The capo can also run on a [Sprite](https://docs.fly.io/sprites) as the `fio` service, from the
same code; the Mac is then a worker that connects out to it.

```sh
sprite create fio --skip-console
FIO_PUSH_GH_TOKEN=1 scripts/deploy.sh fio      # or: TARGET=sprite bb deploy
sprite config update -s fio --url-auth public  # the app's own token protects the API
```

`deploy.sh` builds, uploads, and runs `scripts/install.sh` on the Sprite, which installs
production dependencies, stops the service, backs up `~/data/fio.db` (the ten newest backups
are kept), places `github.token` when `FIO_PUSH_GH_TOKEN=1` passed this machine's `gh auth
token`, creates `fio.token` on the first install, swaps in the new version, restarts, and rolls
back if `/api/status` does not answer within 30 seconds. The app token is copied back to
`./fio.token` for the bb tasks (`TARGET=sprite`) and for workers. `FIO_WATCH_MINUTES`,
`FIO_SPRITE_WORKERS`, `FIO_SUMMARIZE_EVERY`, `FIO_CONTEXT_BUDGET` and `FIO_DEPLOY_SPRITE` pass
through to the service.

Deploy once merges settle: with `FIO_DEPLOY_SPRITE` set to the capo's own Sprite, each watch
tick compares the default branch of fio's repo (`FIO_SELF_REPO`, default `joshrotenberg/fio`)
with the deployed commit. When main is ahead, no merge landed in the last
`FIO_DEPLOY_SETTLE_MINUTES` (default 10), and no deploy is queued or running, it queues one
`deploy` job of the default branch. A merge from the watch loop or the chat restarts the window;
a merge made on GitHub counts by its commit time, so it ships within one window plus one tick.
A head whose deploy already ran is not queued again until main moves. A worker with the `sprite`
CLI (declared as the `sprite` credential) runs it in a fresh worktree of the default branch:
`npm ci`, then `scripts/deploy.sh` with the capo's own settings, so the new version keeps them.
The job report lists the pull requests it shipped. A deploy workflow on push to main waits for
Actions minutes.

Open `https://<url>/?k=<token>` once on the phone to sign in, then add it to the home screen.
For the capo's own model calls on the Sprite, sign `claude` in once: `sprite console -s fio`,
then `claude` and `/login`; or put an Anthropic key in `~/data/anthropic.key`. A worker on the
Mac points at it with `FIO_URL=https://<url> FIO_TOKEN=<token> npm run worker`.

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

## Release pull requests

Generated release PRs have `kind: release` and parsed release metadata in `repo_dashboard`
and `/api/repos`. fio detects `release-plz-*`, `release-please--*`, and
`changeset-release/*` branches, and bodies identifying those generators. Ordinary PRs with
release-bearing changes ask for confirmation: a title starting with `release`, `chore: release`,
`chore(release)`, or `publish`; a `release/` or `publish/` branch; the `release` label; or a
changed `CHANGELOG.md`, `CHANGES.md`, `package.json`, `Cargo.toml`, `mix.exs`, `pyproject.toml`,
or `build.zig.zon` at any directory depth. Any edit to a listed manifest currently counts,
since the decision sees changed paths rather than diffs. Ordinary release words in a PR's
description do not count. Explicit `BREAKING CHANGE:` declarations still ask for confirmation.
Issues use the title check only.
`FIO_RELEASE_PRS` accepts a JSON object of per-repo overrides: for example,
`{"owner/repo":{"branches":["ship/"]},"owner/manual":false}` adds a branch prefix for one
repo and disables detection for another. Prefixes augment the known tool patterns.

Releases have their own dashboard section and per-repo groups in Repos and Changes. They
show per-package versions, changelog entries, shipped PRs, CI and semver results, and approved
PRs waiting to merge. Metadata that cannot be fetched is shown as incomplete. A cheap
`check_release` job verifies the bump against commits since each package's previous tag,
changelog coverage of merged PRs, and CI and configured semver checks. Without CI it runs
the repository's checks. Its verdict is tied to both the head and base commits.

Release PRs receive no code review or conflict-fixing job. Failed checks or conflicts need
regeneration by the release tool. Release merges always require confirmation, including on
private repos. The confirmation re-reads the release and refuses a changed head, base, check
state, or pending-work list. Approved PRs must merge first so the release tool can regenerate
the release. Superseded release proposals become stale. After a merge made by fio or discovered in Changes, fio records
that publication is pending, then checks for GitHub releases each minute and notes the
published versions and tags with links when they appear. Pending publication checks survive
a restart.

## Dependency pull requests

The watch loop recognizes Dependabot and Renovate by author (`dependabot`, `dependabot[bot]`,
`renovate`, or `renovate[bot]`) or a `dependabot/` or `renovate/` branch. These PRs are never
release-bearing and skip agent review and repair work. Repository CI supplies the check
result; without CI, fio runs the repository's checks against the head as usual. Failing
checks stay on the dependency card with a checks link. Conflicts request a bot rebase once
per head: `@dependabot rebase`, or Renovate's rebase checkbox on the current PR body.

Passing, mergeable updates on private repos merge directly using an allowed method. Public
updates share one card per repo with per-PR Merge and Merge all controls. Merge all enables
GitHub auto-merge when the repo allows it, otherwise it merges each PR directly. Confirmation
covers only the displayed proposals and rechecks their heads, checks, and mergeability.
Major version changes detected from titles, Dependabot package update lines, or Renovate
tables, and explicitly marked major updates, always ask separately. Updates without parsed
version details also ask separately and display the PR title on the card. Workflow and
deployment script changes still ask under the reach rule; upstream release notes do not
trigger that rule.
