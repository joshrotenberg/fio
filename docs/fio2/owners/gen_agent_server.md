# Owner notes: gen_agent_server

## Responsible for

- Package C: the changes fio 2 needs in genagent/gen_agent_server (labels,
  job lineage and delegation limits, scoped runner access), and package B's
  asks of the server once they pass the `docs/LAYERING.md` test.
- Keeping gen_agent_server free of fio-specific and backend-specific code:
  fio must run on any single gen_agent backend.

## In flight

| Slice | Branch | State |
|---|---|---|
| 1: labels on agents | `feat/agent-labels` | genagent/gen_agent_server#196, merged |
| 2: job lineage, depth and fan-out limits | `feat/job-lineage` | genagent/gen_agent_server#197, merged |
| 3: scoped principals (#153) | `feat/scoped-principals` | genagent/gen_agent_server#198, merged |
| 4: job change subscription (package B ask) | `feat/job-change-subscription` | genagent/gen_agent_server#199, merged |
| 5: agents supervised under the server (package B ask) | `feat/supervised-agents` | genagent/gen_agent_server#200, merged |
| Changelog and Hex package metadata | `chore/release-0.7.0` | genagent/gen_agent_server#201, merged; superseded by #210 and #211: the hand-written section is now "0.7.0: changes before release-please" and `v0.7.0` is tagged |
| 6: labels on `run` (package B ask) | `feat/run-labels` | genagent/gen_agent_server#202, merged |
| 7: job labels and a `job_list` labels filter (package B ask) | `feat/job-labels` | genagent/gen_agent_server#203, merged |
| 8: `runner_labels` for runs (package B ask) | none | No PR: the server already gives a run's caller visibility of its labels |
| 9: acknowledged, synced job acceptance and settlement (package B ask) | `feat/durable-job-writes` | genagent/gen_agent_server#204, merged; follow-up fix #206 moved the store wait out of the scheduler, merged; remaining timeout windows fixed by #216 (closes #209), merged |
| Project standard: credo, dialyxir, quality gate, CI, guides | `chore/credo-dialyzer-findings`, `chore/project-standard-tooling` | genagent/gen_agent_server#207 and #208, merged |
| Releases with release-please | `chore/release-please` | genagent/gen_agent_server#210, merged; release PR #211 merged and `v0.7.0` tagged at `086cfb1` (everything through #205, slice 10); not on Hex |
| 10: runner job visibility (package B ask) | `feat/runner-job-visibility` | genagent/gen_agent_server#205, merged (breaking); fio main pins its merge `75389bc` |
| 11: public runner projection, `actor: :runner` on reads | `feat/runner-view` | genagent/gen_agent_server#212, merged |
| 12: `job_changes` cursor documented as stable | `docs/job-changes-cursor` | genagent/gen_agent_server#213, merged |
| 13: `job_changes(from: :oldest)` replay with a `complete` flag (package B ask, #217) | `feat/job-changes-from-oldest` | genagent/gen_agent_server#219, draft |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | Labels: at most 32, key `[A-Za-z0-9][A-Za-z0-9._:/-]{0,62}`, string values of at most 256 bytes, no control characters | Bounded, safe to show and filter on |
| 2026-12-18 | A labels-only update does not restart the agent and keeps its revision; it works while the agent is busy | Labels are metadata, not behaviour |
| 2026-12-18 | A seed or saved agent with invalid labels is quarantined, like any other invalid definition | Accepted by the build leader on #196 |
| 2026-12-18 | Job lineage (`parent_job`, `root_job`, `depth`) and the depth and fan-out limits live in server core | Every multi-agent host that delegates needs them (LAYERING) |
| 2026-12-18 | The parent must exist, be visible to the caller and be running; limits come from `"delegation": {"max_depth", "max_children"}` and bind only callers that state `parent_job` | Accepted by the build leader on #197; scoped principals close the gap |
| 2026-12-18 | A scoped principal is a runner with a reach: named agents, a label selector, its own run agents, and allowed personas. Configured with `--principals-file`, one token file per principal | #153; no new role, so runner safety rules still apply |
| 2026-12-18 | A principal with a `session_agent` gets that agent's running job forced as `parent_job` | Closes the caller-stated parent gap from #197 |
| 2026-12-18 | Scoped principals cannot use `agent_message`, `hook_event`, `monitor`, `usage` or the task tools yet | They read server-wide data with no scope filter |
| 2026-12-18 | Reviews use a fresh Claude reviewer (`claude -p`, no shared context), not Codex | Codex unavailable until next week |
| 2026-12-18 | Package B's job change subscription and agent supervision both pass LAYERING and become slices 4 and 5 | Any multi-agent host needs push job changes and agents that follow the server's lifecycle; gen_agent already offers `child_spec/2` with a caller-owned task supervisor, so no gen_agent change is needed |
| 2026-12-18 | The plain runner token sees jobs created by scoped principals as metadata only | Review of #198; principal jobs are new, so no existing runner behaviour changed |
| 2026-12-18 | Session agent inference keys on "the session agent is busy", not on the caller; the principal token must stay with the session agent only | Review of #198; documented in the README, delegation depth is effectively 1 under inference |
| 2026-12-18 | Job change subscription is in-VM only (`subscribe_job_changes`), admin only, no MCP tool; the ref is a monitor alias of the Jobs process | MCP over HTTP has no push channel here; the alias drops late messages after unsubscribe (review of #199) |
| 2026-12-18 | Agents run under `<server>.Agents` with prompt tasks under `<server>.AgentTasks`; a new manager stops the previous manager's agents before boot | Agents stop with the server, so an in-VM restart relaunches them instead of quarantining them. `GenAgent.stop(name)` with the default supervisor no longer stops them |
| 2026-12-18 | Stay on a git dependency with no Hex publish until the API settles in M2 | Josh's decision |
| 2026-12-18 | `v0.7.0` is tagged on GitHub, not published to Hex; releases from now on go through release-please (no publish job), and CHANGELOG.md is written by it | Josh's decision to tag; the release body links the hand-written "0.7.0: changes before release-please" section |
| 2026-12-18 | `run` takes `labels`; a scope's label selector never matches a run agent (internal `"run"` spec key); at boot, the `"principal"` and `"run"` keys are removed from seeds and stored definitions | Labels a caller chooses must not place its run agent in another principal's reach (#202) |
| 2026-12-18 | Run agents' labels match the `agent_list` labels filter like any agent's; they show `ephemeral: true` so a router can tell | Package B asked for it; flagged in review of #202 and documented rather than filtered; accepted by the build leader on #202 |
| 2026-12-18 | Jobs keep a snapshot of their agent's labels from submission (saved; in full job entries and in `job_changes` entries, not the summary view or the change snapshot), with a `labels` filter on `job_list` in both views. The filter only narrows jobs the caller can already see. Over MCP, the plain runner token sees and matches labels only if the agent had `runner_access` at submission, a scoped principal only on its own jobs. In-VM, `get_job`/`list_jobs` return labels as stored and only matching follows the rule; a host that projects jobs itself checks `job_labels_visible?/2`. Older jobs carry `{}` (no key for runners) | Lets fio find a disposed run agent's jobs by label and drop `agents_meta`. Snapshots, because live labels vanish with a run agent. The `runner_access` rule so a runner never learns labels of an agent it could not read, even if the agent is opened later; the scope rule because a snapshot can predate a principal's reach (review of #203) |
| 2026-12-18 | Job acceptance and settlement are acknowledged, synced writes: with a store that has `put_durable/2` (the file store), an accepted job is synced before `submit` returns, and an outcome before it is announced. A store with only `put/2` writes without a sync; the memory store writes nothing. An outcome whose write fails or misses its deadline is still announced, and the failure shows in `job_store` health. The wait happens outside the scheduler (the writer acks back), with a per-caller deadline from `:job_store_timeout_ms` (default 10000, at most 12000) | An abrupt stop must not lose an accepted job or an announced outcome (#204); a stalled store must not stall the scheduler (#206) |
| 2026-12-18 | The plain runner token sees only its own jobs and jobs on agent definitions (incarnations) it reaches now; `runner_job_visibility: :all` restores the old rule. Applied to `job_list`, `job_get`, `job_wait`, `job_cancel` and lineage links; `usage` is not filtered | Replaces `Fio.Agents.visible/2`, by incarnation rather than name so a recreated agent does not expose its predecessor's jobs (#205). With the in-memory agent store, seeded agents' history hides after a restart |
| 2026-12-18 | The runner projection is public as `GenAgentServer.RunnerView`; its reads apply visibility and projection together, default to the runner view, and raise on `:role` or an unknown `:actor` | fio serves runners in-VM and needs the same view as MCP without copying private helpers (#212) |
| 2026-12-18 | The `job_changes` cursor contract is the shape `<epoch>:<position>` (at most 53 bytes, case-sensitive), ordering within an epoch, resync for an epoch the server no longer holds, and validity only for the issuing server. Position arithmetic and the random epoch are current behaviour, not promised | fio stores the cursor; the narrow contract leaves room for filtered or durable feeds (#213) |

## Next session needs to know

- Worktrees live under `~/Code/worktrees/genagent/gen_agent_server-<slice>`,
  each branched from up-to-date origin/main (or the slice it stacks on). The
  canonical checkout stays as it is.
- Checks before every push: `mix quality` (audit, unused deps, format,
  compile, credo strict, tests, and the `gas` contract scripts), plus
  `mix quality.types` (dialyzer), `mix docs --warnings-as-errors` and
  `mix hex.build --unpack --output /tmp/pkg`. For workflow changes, also
  `actionlint` and `zizmor --offline .github/`. CI runs Elixir 1.19/OTP 27
  and 1.20/OTP 29, dialyzer, docs and package, and workflow lint. AGENTS.md
  records the project rules.
- Base every PR on main; the build leader squash-merges. Every PR body has
  "What it adds", "Ported", "Tool surface", "Review", "Local checks" and
  "CI" sections, plus a "LAYERING:" paragraph for feature slices. Docs go in `guides/` (library, MCP server, plugins); the
  README is short. Do not edit CHANGELOG.md: release-please writes it from
  conventional commits, so a breaking change needs `!` and a
  `BREAKING CHANGE:` footer.
- No version bump, release PR merge, tag or Hex publish: a release is
  Josh's call. fio pins gen_agent_server by git ref and package B owns the
  pin. fio main pins `75389bc` (#205), which includes everything through
  slice 10. Current main is `acce041ee0604061cbc7097f39948ac204c769a8`
  (#216 merge), which adds slices 11 and 12 and the #209 fix. The next pin
  target for package B is the #219 merge, once it lands: fio's feed needs
  `from: :oldest`.
- `v0.7.0` (`086cfb1`) covers everything through #205. #212, #213, #215
  and #216 are on main but untagged. release-please keeps release PR #214 open
  ("release 0.7.1": a `feat` before 1.0 bumps the patch). Leave it alone:
  merging it tags `v0.7.1`, which is Josh's call; package B can then pin
  the tag.
- Next for package C, unless Josh picks otherwise: #219 to merge, then
  #218 (low priority).

## Open items

Parts of #153 not covered by #198:

- Project roots and per-operation grants.
- History and memory grants.
- Live revocation without a restart (scopes are read at start).
- Scope-aware `monitor`, `usage`, the task tools, `agent_message` and
  `hook_event`. Scoped principals are refused these with
  `scope_unsupported` until then.

Follow-ups to #216 (#218, low priority):

- The delete of a refused acceptance record is not synced, so after an OS
  crash or a failed delete that record can come back as `lost`. Proposed:
  an optional synced-delete store callback.
- No test covers a writer restart during an acceptance (the claims table
  by id).

The `job_changes` feed (#213, #219):

- #213 made the cursor format stable but not the position arithmetic, so
  fio's `lib/fio/agents/feed.ex` must stop building `<epoch>:0` cursors.
  #219 replaces that read with `job_changes(from: :oldest)`, a page from
  the oldest transition still kept plus `"complete"`, and
  `subscribe_job_changes(from: :oldest)`, which returns every retained
  change with the subscription.
- What package B changes in the feed, once #219 merges and is pinned:
  - subscribe (and resubscribe after `:DOWN`) with `from: :oldest`, and
    process the returned `"changes"` before the pushed messages; this
    covers the jobs recovered as `lost` at the start of a run;
  - on `resync_required`, read `job_changes(from: :oldest)` and page on with
    the returned cursors instead of building `<epoch>:0`;
  - when `"complete"` is false, `job_get` the jobs it tracks and list
    retained jobs for any it never saw; expired jobs cannot be recovered;
  - use only cursors the server returned.

Known limits:

- The plain runner token can still reach a principal's `run` agents.
- Run agents' labels are chosen by their caller, so a host that routes work
  by label with the runner token can match a principal's run agent and,
  through the `job_list` labels filter, its jobs. Its only marker is
  `ephemeral: true` (#202, #203).
- Session agent detection keys on the session agent being busy, not on the
  caller. The principal token must stay with the session agent only, and
  delegation depth is effectively 1 under inference.
- A new principal given an old principal's name inherits its jobs (full
  details).
- A session report an agent sent to a manager that then crashed is lost: the
  relaunch resumes the last saved session id (#200).
- Behaviour change in #200: `GenAgent.stop(name)` with GenAgent's default
  supervisor no longer stops a server agent; use
  `GenAgentServer.stop_agent/2` or `GenAgent.stop(name, GenAgentServer.Agents)`.
- Behaviour change in #203: `list_jobs(actor: :runner, view: :summary)` uses
  the runner role instead of the admin projection. fio calls
  `list_job_summaries/2` directly, so it is not affected.
- Breaking change in #205: the plain runner token no longer sees jobs of
  agents closed to it, of agents since closed or recreated, or (with the
  in-memory agent store) of seeded agents from before a restart.
- Behaviour changes in #204 and #206: `submit` and `run` can return
  `job_store_unavailable`; a stalled store delays a submit for up to
  `:job_store_timeout_ms`; each acknowledged write costs about one fsync
  with the file store, and a mass settlement (an agent removed with a long
  queue) one per job; `max_pending` counts accepting jobs that `capacity`
  does not show.
- `get_job/2` and `await/3` apply visibility only with `actor: :runner` or a
  `:scope` (#212); without one they read as admin, as before.
