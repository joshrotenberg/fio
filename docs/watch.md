# Watch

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
