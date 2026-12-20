# Owner notes: agents

## Responsible for

- Package B (the Agents facility): gen_agent_server embedded in fio with the
  Claude and Codex backends, its operations as `agents_*` tools, kind and
  parent on every agent, the three access levels mapped onto its admin and
  runner roles, starter personas, `system_doctor` with the provider login
  check, job changes in Activity, and restart behaviour.
- The list of gen_agent_server workarounds for package C (below).

## In flight

| Slice | Branch | State |
|---|---|---|
| B1: embed gen_agent_server, personas from config, read tools | `fio2/b-agents` | #179, merged |
| B2: write tools, kind and parent, idempotency, leader reads | `fio2/b-agents-write` | #183, merged |
| B3: `system_doctor`, provider login on the smoke page | `fio2/b-doctor` | #184, merged |
| B4: job changes in Activity, restart and lost jobs | `fio2/b-activity` | #191, merged |
| Done-check | `fio2/b-done-check` | passed 2026-12-18, see below |
| S1.1: Owners facility | `feat/owners-facility` | #222, merged |
| S1.2: Tasks facility, MCP connection for owners and workers | `feat/tasks-facility` | #224, merged |
| S1.3: Minimal Policy | `feat/minimal-policy` | #226, merged |
| S1.4: Session rotation with ownership epoch | `feat/session-rotation` | #228, merged |
| Brief read and hung provider check fixes | `fix/brief-read-and-doctor` | #230, merged |
| Owner tasks in their own worktree | `feat/task-worktrees` | #234, merged |
| S1.5: fio's own owner and the S1 done-check | `docs/fio-owner` | see [fio.md](fio.md) |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | gen_agent_server is a git dependency pinned to a commit of main (75ae8fd, version 0.7.0; now the release tag v0.7.1, the release commit on top of 9bd6bc0 (job_changes from: :oldest, per-call acceptance), with package C's labels, lineage, scoped principals, job change subscription and supervised agents, still not on Hex by Josh's choice); backends `gen_agent_claude ~> 0.9.0`, `gen_agent_codex ~> 0.11.1` as it requires | 0.7.0 is not on Hex |
| 2026-12-18 | One named instance, `Fio.AgentServer`, started by `Fio.Agents.Runtime` after the MCP executor. State in `<data_dir>/agents/agents.json`, job log in `<data_dir>/agents/jobs.jsonl`, directory 0700 | Brief B step 1; files the node already owns |
| 2026-12-18 | No task store yet | Tasks is stage two |
| 2026-12-18 | `FIO_*_TOKEN` scrubbed from agent environments (`scrub_env`) | Agents must not inherit fio's tokens |
| 2026-12-18 | Starter personas in `config :fio, Fio.Agents, personas:`: `claude-builder` (accept_edits), `codex-builder` (workspace_write, never ask), `claude-reviewer` (plan), `codex-reviewer` (read_only, never ask). Saved state wins over the seeds | Brief B step 5 |
| 2026-12-18 | Access: admin maps to gen_agent_server admin, scoped to its runner role, runner gets no agents tools | Design: a task cannot start agents or read other work; until C, the runner role is one shared principal |
| 2026-12-18 | Integer arguments sent as `1.0` are truncated before use | The schema check accepts them (Codex review of B1) |
| 2026-12-18 | Reviews: B1 had a Codex review. From B2 on, a fresh Claude reviewer with no shared context, until Codex is back; Codex once, low model and effort, for B's done-check | Josh, 2026-12-18: Codex usage nearly used up |
| 2026-12-18 | (Superseded by labels below) Kind and parent live in fio table `agents_meta` (agent name, kind, parent). `agents_agent_start` defaults kind to `owner`; `agents_run` records its throwaway agent as `task`; `agents_agent_stop` deletes the row. Parent is a free label from the caller | Brief B step 3; no labels upstream yet. fio does not know which agent is calling, so it cannot fill parent itself |
| 2026-12-18 | `idempotency_key` on `agents_agent_start`, `agents_submit`, `agents_run`, in table `agents_requests`: the first call claims the key, a repeat with the same arguments gets the stored result, other arguments are `conflict`, a failed first call frees the key | Design Conventions |
| 2026-12-18 | Error codes: `not_found`, `conflict`, `invalid_options`, `limit_reached`, `not_delivered`, `unavailable`. Admin messages carry the server's reason; scoped messages never do | One code per kind of failure; no backend text to scoped callers |
| 2026-12-18 | Write access: personas and agent lifecycle admin only; `submit`, `run`, `job_cancel`, `agent_notify`, `agent_message` admin and scoped (gen_agent_server's runner checks apply); `job_changes` admin only | Design access table |
| 2026-12-18 | Idempotency keys are scoped by access level, the job id is stored as soon as the job starts and repeats re-read the job through the caller's projection; a claim with no result older than 2 minutes is free again, a fresh one answers `unavailable` | Fresh Claude review of B2 |
| 2026-12-18 | Leader reads (from package D): `agents_persona_list` gives each persona's resolved backend and `available`; `agents_job_get`/`agents_job_wait` return `done`, and a timed-out wait adds a "still running" message; `agents_job_list` entries carry `kind` and `parent` and take a `parent` filter | Package D's leader skill had to explain these |
| 2026-12-18 | No provider or reviewer choice in the facility: personas are identity, the caller picks one | Design PR 182 and Josh's Policy decisions (PR 186) |
| 2026-12-18 | `system_doctor` lives in a new `Fio.System` facility (admin and scoped). One check per available backend, configured by backend name in `config :fio, Fio.System, provider_checks:`; Claude asks `claude auth status --json`, Codex `codex login status`; no check means `unknown`. The smoke page runs it after mount and shows failing checks in a red alert | Brief B step 6; backend-agnostic rule (PR 182) |
| 2026-12-18 | The fake provider stub writes its log line in one write | Concurrent doctor checks interleaved its lines |
| 2026-12-18 | `system_doctor` checks only the backends `:enabled_backends` keeps (same list as the seeds); a status command over its timeout has its OS process killed; the smoke page reads a result shared by open pages (60 s) and re-checks every 5 minutes; check messages say "logged in" without the auth method; checks use the tool on the node's PATH and its environment, not a persona's binary or env | Fresh Claude review of B3 |
| 2026-12-18 | `Fio.Agents.Feed` reads gen_agent_server's job change feed every 500 ms and appends one Activity event per change (facility `agents`, kind `job_<status>`, subject agent, ref job id). It starts each new run of the agent server from that run's first change, so lost jobs from recovery are reported once. Run and position are kept in `:persistent_term`, so a feed restart carries on; a failed read keeps the position; falling behind the server's 256-change window appends one `job_changes_skipped` event and carries on from the newest | Brief B step 7; fresh Claude review of B4 found a rewind loop and duplicates in the first version; the feed has no push and recovery emits no telemetry |
| 2026-12-18 | Restart test: stop the agent server with a job running, stop the agent processes, start the server again; the job is `lost`, reported, not replayed; the named agent has its session id | Brief B step 8 |
| 2026-12-18 | `claude-builder` seed: `allowed_tools` Edit inside its working directory (Write is checked against Edit rules), Bash for git and mix (plus their rtk-rewritten forms); everything else still asks and is refused unattended. Not a sandbox: git and mix can run any command, and the node user's Claude Code settings add allow rules. `codex-builder` keeps `workspace_write`. An agent without a `working_dir` runs in `<data_dir>/agents/work`, never in the node's own directory | Josh, 2026-12-18 (leader's card); the done-check builder could not edit or commit. Config only until Policy owns it |
| 2026-12-18 | Kind and parent are labels `fio.kind`, `fio.parent` on named agents; a kind or parent update is a labels-only update (no restart) and drops any older `agents_meta` row; reads prefer labels, then the row | gen_agent_server labels (196) |
| 2026-12-18 | Lineage: `parent_job` on `agents_submit` and `agents_run`; `parent_job`, `root_job`, `depth` on jobs, list entries and the scoped projection of the caller's own jobs; delegation limits pass through from config | gen_agent_server lineage (197) |
| 2026-12-18 | Scoped principals: named scoped tokens from `config :fio, Fio.MCP, principals:` (token and scope), checked at boot; agents calls pass the principal's `GenAgentServer.Scope`; visibility and full records follow the scope (own jobs = created by the principal); monitor and agent_message refused to principals; idempotency keys per principal. The shared scoped token keeps its runner behaviour | gen_agent_server scoped principals (198) |
| 2026-12-18 | `Fio.Agents.Feed` subscribes to job changes (`subscribe_job_changes`); the change right after its position is appended from the message, anything else is caught up from `job_changes`; a fallback read every 5 s; resubscribes 500 ms after the agent server's jobs process goes down. A busy feed loses nothing (messages queue); only a feed that was down can skip | gen_agent_server job change subscription (199) |
| 2026-12-18 | Job kind and parent come from the job's labels (a snapshot at submit), shown only where `job_labels_visible?` allows; run agents' kind and parent are fixed at the run; fio writes no `agents_meta` rows for runs | gen_agent_server job labels (203) |
| 2026-12-18 | `Fio.Agents.RequestsPruner` deletes stored idempotency keys older than `requests: [ttl_ms:]` (24 h from the start they name, as the table has no settle time) every `prune_every_ms` (1 h); claims in flight follow the stale-claim rule | Leader's choice after the C swaps |
| 2026-12-18 | Runner job visibility follows gen_agent_server (`:reachable`): the shared scoped token keeps every job it started, even after the agent closes to runners; jobs of earlier launches of a recreated agent are hidden | Replaces fio's own filter, which kept only ephemeral runs |
| 2026-12-20 | Per-owner scoped principal deferred (design.md, Owners): all owners share the scoped token; caller identity comes from the leader's call via `asked_by` tags | No per-agent secret path in gen_agent_server to hand a token to an owner's agent |
| 2026-12-20 | An owner's agent is `owner-<name>`, started through `Fio.Agents` on the first `owners_ask`; asks are recorded in `owners_asks` with tags and caller | Owners stays thin over Agents; gen_agent_server resumes the agent after a restart |
| 2026-12-20 | A task's worker reports with a per-task report key that fio puts in its prompt; scoped and runner callers must give it | Limits a worker to its own task under the shared runner token (gas 224 would do it upstream) |
| 2026-12-20 | Minimal Policy: the brief opens the session's first prompt (a task's prompt, an owner's first ask after its agent starts) rather than a system prompt | Setting a system prompt needs a backend option name, which facility code must not hold |
| 2026-12-20 | Policy's role personas live in `config :fio, Fio.Policy, personas:`; the provider rule picks among those whose backend is enabled | Provider names stay in configuration |
| 2026-12-20 | Agents reach fio's MCP through `config :fio, Fio.Agents, connect:` per backend (Fio.Agents.Connection): Claude gets an mcp_config file (0600) plus `mcp__fio` in allowed_tools, Codex gets config_overrides and a token in env | Provider specifics stay in configuration; tokens never in an option admins read back |
| 2026-12-18 | Tests run agents on `Fio.Test.FakeAgentBackend`, registered as both `claude` and `codex` in test config | Personas load unchanged; no provider is reachable |

## Workarounds for package C

| What fio needed | What gen_agent_server has | What fio does instead |
|---|---|---|
| Runner projection of jobs (metadata only for admin jobs, error codes only) from the facade | Done upstream (212): `GenAgentServer.RunnerView` (`job/2`, `list_entry/2`) | fio projects through it; `depth` is no longer shown on jobs the caller did not start |
| Safe error text for runners | Done upstream (212): `RunnerView.error_text/2` | Reasons fio does not map itself get its text for non-admin callers; backend text never reaches runners |
| More than one restricted principal | Done upstream (198); named principals from config (this change) | The shared scoped token still sees all runner-created work; give owners principals |
| gen_agent_server on Hex | 0.7.0 unreleased | Git dependency pinned to a commit |
| Runners must not see jobs of ordinary agents closed to them | Done upstream (205): `runner_job_visibility: :reachable` (default) hides them from list, summary, get and cancel | fio uses upstream's filtering; its own filter is gone |
| A job accepted or settled is on disk before the call returns | Done upstream (204): submit and run return after the acceptance write; `job_store_unavailable` on a failed or stalled write | Mapped to `unavailable` ("not accepted; nothing is running") |
| Labels on agents | Done upstream: agents (196), run (202), job labels (203) | `agents_meta` now only for agents and jobs from before labels; no new rows. Could be dropped with a migration once old jobs have expired |
| Idempotency on submit, run and agent_start | None | `agents_requests` table, pruned hourly of keys older than `requests: [ttl_ms:]` (24 h); a start that succeeded but was cut off before storing its job id (under 2 minutes) can run twice after the claim goes stale |
| Who is calling, as an agent | The runner principal is shared | `parent` is a label the caller passes |
| Job changes pushed to a listener, and lost jobs from recovery in that feed | Done upstream (199, 213, 219): `subscribe_job_changes`, stable cursors, and `from: :oldest` with `complete` | The feed starts each run from the oldest change kept, so lost jobs are reported once; not reported: changes before the oldest kept when `complete` is false (one `job_changes_skipped`), and a tracked job since expired |
| Agents stopped with the server | Done upstream (gen_agent_server 200, in 01a8932): agents stop with the server and relaunch after an in-VM restart | The restart test no longer stops agents itself |
| Exits from the job scheduler as errors | `await` exits if the scheduler dies mid-wait | fio catches the exit in job reads and returns `unavailable` |

## Done-check, 2026-12-18

Run against a dev node of main (port 4791, its own data dir), calling `/mcp` with the admin token from a script, as any session would.

| Step | Result |
|---|---|
| `system_doctor` | pass: backends claude and codex, both logged in |
| `agents_persona_list` | four personas, each with its backend and `available: true` |
| Claude task: `agents_agent_start` dc-builder (claude-builder, parent done-check), `agents_submit` "add sub/2 to calc.ex" | Ran. The agent added `sub/2` once it was allowed to edit (see the finding below) |
| Codex review: `agents_run` codex-reviewer, reasoning effort low, idempotency key | Ran once: "sub/2 correctly returns a - b. No issues found" |
| Restart mid-job: a long Claude turn running, the node's BEAM killed with `kill -9`, node started again | The job is `lost` (`done: true`), Activity has one `job_lost` event saying it was not replayed, dc-builder came back with the same session id and, asked without tools, named the function and branch from before the restart |
| `agents_job_list` with `parent: done-check`, summary view | All six jobs, owner and task kinds, the lost one among them |

Finding: the `claude-builder` seed (`permission_mode: accept_edits`) could not edit `calc.ex` or run `git` in a fresh repository outside a trusted project; the agent reported that approval was needed. Adding `allowed_tools: ["Edit", "Write"]` let it edit; `"Bash(git:*)"` let it create a branch but not run `git add`. A builder that runs unattended needs its tool allowances set. Which tools to allow is a standing rule, so it belongs with Policy (design PR 186) or in the persona config Josh chooses; fio's facility code is unchanged.

Codex jobs report no model and no cost (`model: null`, `cost_usd: null`); token usage is reported.

## Next session needs to know

- S1 done-check passed (text tasks alternate providers). Codex under `workspace_write` cannot commit, so whether build tasks alternate onto Codex is Josh's call. Until he decides, builds stay on Claude and Codex does reviews (leader, 2026-12-20).
- Codex task workers can call `tasks_update` and `task_update` and nothing else (PR 237). A Codex owner's tool list is issue 238.
- gen_agent_server gives the worker its report key (gas 232, adopted with the repin to 13a823c); fio passes it through.
- Open leftovers: issues 227, 231, 232, 233, 235 and 238. Fix the asked_by 80-character cap (223).

- Read `docs/fio2/README.md`, `design.md` (Agents section and Conventions),
  then Brief B in `briefs.md`.
- Until Codex is back, every PR gets a fresh Claude reviewer with no shared context, run in its own worktree, before it is marked ready. The
  leader merges. GitHub Actions is blocked by billing, so record local check
  results in the PR body.
