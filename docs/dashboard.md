# Dashboard

The panels beside the chat and what they show.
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
- Layout: the chat fills a phone, with panels in a sheet. Tablets use one panel column;
  desktops put Environment and Context on the left, and Repos, Records, Changes, Watch, and
  Jobs on the right. Each desktop sidebar scrolls independently of the chat.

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
