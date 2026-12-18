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
| Changelog and Hex package metadata | `chore/release-0.7.0` | genagent/gen_agent_server#201, merged; CHANGELOG lists everything since 0.6.0 under Unreleased; version stays 0.7.0, no tag or publish |
| 6: labels on `run` (package B ask) | `feat/run-labels` | genagent/gen_agent_server#202, merged |
| 7: job labels and a `job_list` labels filter (package B ask) | `feat/job-labels` | genagent/gen_agent_server#203, draft; fresh Claude review applied, CI pending |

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
| 2026-12-18 | Stay on a git dependency with no tag or Hex publish until the API settles in M2; 0.7.0 stays unreleased, changes listed under Unreleased | Josh's decision |
| 2026-12-18 | `run` takes `labels`; a scope's label selector never matches a run agent (internal `"run"` spec key); at boot, the `"principal"` and `"run"` keys are removed from seeds and stored definitions | Labels a caller chooses must not place its run agent in another principal's reach (#202) |
| 2026-12-18 | Run agents' labels match the `agent_list` labels filter like any agent's; they show `ephemeral: true` so a router can tell | Package B asked for it; flagged in review of #202 and documented rather than filtered; accepted by the build leader on #202 |
| 2026-12-18 | Jobs keep a snapshot of their agent's labels from submission (saved; in full job entries and in `job_changes` entries, not the summary view or the change snapshot), with a `labels` filter on `job_list` in both views. The filter only narrows jobs the caller can already see. Over MCP, the plain runner token sees and matches labels only if the agent had `runner_access` at submission, a scoped principal only on its own jobs. In-VM, `get_job`/`list_jobs` return labels as stored and only matching follows the rule; a host that projects jobs itself checks `job_labels_visible?/2`. Older jobs carry `{}` (no key for runners) | Lets fio find a disposed run agent's jobs by label and drop `agents_meta`. Snapshots, because live labels vanish with a run agent. The `runner_access` rule so a runner never learns labels of an agent it could not read, even if the agent is opened later; the scope rule because a snapshot can predate a principal's reach (review of #203) |

## Next session needs to know

- Worktrees live under `~/Code/worktrees/genagent/gen_agent_server-<slice>`,
  each branched from up-to-date origin/main (or the slice it stacks on). The
  canonical checkout stays as it is.
- Checks before every push: `mix format --check-formatted`,
  `mix compile --force --warnings-as-errors`, `mix test`,
  `python3 -I test/gas_watch_test.py`, `python3 -I test/gas_hook_test.py`.
  The repo has no credo or dialyzer.
- Every PR body has "Tool surface", "Review" and "Local checks" sections and
  updates README.md in the same PR. No version bump, tag or Hex publish: a
  release is Josh's call (see Decisions). fio pins gen_agent_server by git
  ref; package B owns the pin. fio main pins `0cca4a2` (#201); the next pin
  target is `52e034abd975b0843682f5353d4b14fc426e1653` (#202 merge), which
  includes #196 through #202.

## Open items

Parts of #153 not covered by #198:

- Project roots and per-operation grants.
- History and memory grants.
- Live revocation without a restart (scopes are read at start).
- Scope-aware `monitor`, `usage`, the task tools, `agent_message` and
  `hook_event`. Scoped principals are refused these with
  `scope_unsupported` until then.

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
