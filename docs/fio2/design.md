# fio 2: detailed design and work packages

Dec 18, 2026 · @Josh Rotenberg

## Shape

fio 2 is an Elixir application. A running copy is a **node**. Every node is a full node: it has every facility, its own store, and its own agents. Nodes know about each other and can delegate to each other. This design builds on [fio 2: facilities design](facilities.md) and replaces the milestone list in [fio 2: staged plan](plan.md). Screens are in the [mockups canvas](mockups/README.md).

Status of this doc: decided points come from Josh on 2026-12-18. Module names, tool names and the work split are my proposal and are meant to be argued with.

### Three kinds of agent

All three are agent sessions. The rules are defaults, not walls.

| Kind | How many | Lifetime | Responsible for | May delegate to | In gen\_agent\_server |
| --- | --- | --- | --- | --- | --- |
| Leader | One per node | Long running | The node itself: the main interface and the root of the system | Owners and tasks, on this node or a peer | A named agent, admin access |
| Owner | Many | Long running | One subject: a repository, a set of repositories, or a topic such as cars or music | Tasks | A named agent with a persona, access scoped to its subject |
| Task | Many | One job, then gone | One thing: do it, research it, review it, report back | Usually nobody | A task (`task_start`): one agent per task, kept until the task closes so it can stop for input and resume; runner access. Quick one-shot work may still use `run` |

- The leader can do work itself, hand it to an owner, or start a task.
- An owner can do work itself or start a task.
- You talk to the leader in the main conversation and to an owner in its own thread. A task reports to whoever started it.
- Claude and Codex are both available for every kind. A persona names the provider, so “the reviewer is the other provider” is a rule about personas.
- **Backend agnostic** (Josh, 2026-12-18). fio must work with Claude only, Codex only, or any single gen\_agent backend. Nothing in a facility names a provider: providers appear only in personas and in configuration. A feature that needs two providers, such as “the reviewer is the other provider”, falls back to the same provider in a fresh session, and the health check says which backends are available. Features a backend cannot support are reported as unavailable, not hidden failures.

### The leader, outside or inside

The leader is a seat, not a process. Whoever holds it has admin access and is where you talk to the node.

|  | Outside leader | Inside leader |
| --- | --- | --- |
| What it is | Your ordinary Claude or Codex session, with the fio plugin | A named agent that fio runs, given fio’s own tools |
| Where you talk to it | In that session, including by Remote Control from the phone | In fio’s Everything screen |
| Survives you closing the laptop | Only if the session does | Yes |
| Available from | M1 | M4 |

Flipping between them should be possible because a session is disposable and context is not. The proposal, to be tested and not yet settled:

- The node records who holds the seat. One holder at a time.
- The leader keeps its working notes in Context under the node’s scope, not only in its own session.
- A flip is a handover: the outgoing leader writes a short note of what is in flight, the seat changes, and the incoming leader starts from the node’s brief and that note.
- Worth trying: when both run on the same machine, the inside leader may be able to resume the outside session itself, since gen\_agent\_server can start an agent from an existing session id.

### One leader across projects

A requirement (Josh, 2026-12-19). Claude projects already work well as owners: each is one subject with its own threads, memory and coordinator. But they can't talk to each other, and nothing coordinates all of them. Today the only bridges are a shared repository, GitHub issues, or Josh pasting a handoff. fio must supply the missing layer:

- **One leader, many owners, any subject.** A single leader coordinates owners whose subjects are different repositories, projects or topics, on this node or a peer. Nothing assumes one repository per leader, or one owner per repository.
- **Over MCP only.** Owners, their sessions and the leader talk through fio's tools (`owners_ask`, Attention, Context, Activity), never through side channels. So any MCP client can hold a seat: an ordinary session, an agent fio runs, or the coordinator of a Claude project with fio connected. The project then acts as an owner's front end, or as the leader.
- **Addressable across the boundary.** An owner is reached by its id (`node/owner/name`), whoever asks and wherever it runs. A message between owners goes through the leader, or through a tool the leader's Policy allows, so one place sees all the cross-project traffic.
- **An owner per project, and asks go to the owner** (Josh, 2026-12-19). In the end, each repository or project has its own owner. When work in one project needs a change in another (adrs needs something in mdbook-lint), the first owner asks the second owner through fio instead of making the change itself. Each owner keeps its own project's context (what the project is, its decisions, its history). How the owners work is the same for all of them by default (see Policy: one rule set by default).
- **The owner set grows as needed.** When an owner needs something from a repository that has no owner, fio suggests creating one, as an Attention item for Josh rather than doing it silently. Owners are added one at a time as the work reaches new projects, not all at once.
- **What this asks of stage two.** Owners (stage two, item 1) and Nodes (item 8) are designed for this from the start. Owner-to-owner asks, and a leader holding many owners across repositories, are tested cases, not later additions.

### Layers

| Layer | What it is | Who uses it |
| --- | --- | --- |
| Core | Plain Elixir modules, one per facility, with a store and events | Everything below |
| MCP | One namespaced set of tools per facility, generated from the core | Every agent, including the leader, and any outside session |
| Screens | Phoenix LiveView, calling the core in-process and following its events | You, on laptop and phone |

Two consequences worth stating:

- **The leader can be an ordinary session.** Because everything is reachable over MCP, the leader can start as your normal Claude or Codex session with the fio plugin installed. fio does not need its own chat screen to be useful. A leader that fio runs itself comes later and uses the same tools.
- **No side doors.** If a screen can do something an agent cannot, the tool is missing. The reverse is allowed only for reads the screens do not show yet.

### Nodes

| Rule | Detail |
| --- | --- |
| Every record has one home node | Ids carry the node, for example `sprite-1/owner/tower-mcp`. Nothing is copied between nodes, so nothing needs syncing |
| An owner stays on its node | Its checkouts and sessions are there. Another node’s leader reaches it by delegating, not by moving it |
| Leaders share knowledge | A leader can read a peer’s activity, attention and context through the peer’s tools, with a token for that peer |
| One node is fine | Local only is a single node. Nothing in M0 to M4 needs a second one |
| Aware, not identical | Nodes know about each other and can work with each other. A node keeps a rough picture of what its peers have, refreshed now and then and on demand. There is no shared live view of everything, and each node’s leader keeps its own conversation |

## Facilities

Each facility is one Elixir module with its own tables and one MCP namespace. A facility may call another facility’s public functions and nothing else of it. The agents facility comes first; fio builds the rest with it.

| Facility | Namespace | What it is for | Starts from |
| --- | --- | --- | --- |
| Agents | `agents_*` | Run agent sessions: personas, named agents, jobs, one-off runs, usage | gen\_agent\_server, embedded as a library |
| Owners | `owners_*` | The registry of owners: subject, kind, checkouts, persona, state | New. Thin layer over Agents |
| Tasks | `tasks_*` | One-off work with a lifecycle: working, needs input, ready for review, stopped, done, dropped | gen\_agent\_server’s experimental tasks |
| Context | `context_*` | Shared memory every agent reads and writes, scoped to node, owner or task: decisions, findings, history, like global ADRs. Not rules | custode’s memories and journal |
| Activity | `activity_*` | What is happening now, as one ordered stream | custode’s feed |
| Attention | `attention_*` | What needs you: questions, approvals, and one derived signal per owner | custode’s asks, gates and attention resolver |
| Policy | `policy_*` | Every standing rule in one place: instructions agents are given, and mechanical rules fio applies at hook points (act, ask or off; persona choice; follow-ups; session rotation), layered node, owner, task | custode’s gates and grants |
| Conversation | `conversation_*` | Messages between you, the leader and owners, in threads | New. Needed when fio runs its own leader |
| Schedule | `schedule_*` | Time, interval and event triggers; cheap sensors that wake an agent only on change | custode’s routines, beats and sensors |
| Nodes | `nodes_*` | This node, its peers, and delegating across them | New |
| System | `system_*` | Settings, health check, usage and spend, self-update and restart | custode’s doctor and spend ledger |

### Agents

The core. Everything else is useless without it, and it is nearly all there already.

- Records: Persona, Agent, Job. All three exist in gen\_agent\_server.
- Tools, kept as gen\_agent\_server names them where they exist: `persona_put`, `persona_get`, `persona_list`, `persona_delete`, `agent_start`, `agent_update`, `agent_stop`, `agent_get`, `agent_list`, `agent_notify`, `agent_message`, `submit`, `run`, `job_get`, `job_list`, `job_wait`, `job_cancel`, `job_changes`, `monitor`, `usage`.
- What fio adds on top: a `kind` on every agent (leader, owner, task), the parent that started it, and the three access levels below.
- Tool names are gen\_agent\_server's under the prefix: `agents_persona_put`, `agents_agent_start`, `agents_submit`, `agents_run`, `agents_job_wait` and so on.
- Agent reads (`agents_agent_get`, `agents_agent_list`) add `kind` (`leader`, `owner` or `task`, or null for an agent fio did not start) and `parent` (a free label naming who started it, or null). `agents_agent_start` takes both and defaults `kind` to `owner`; `agents_run` records its throwaway agent as a `task`. Named agents carry them as gen\_agent\_server labels `fio.kind` and `fio.parent`; one-off run agents carry them too, set by `agents_run` and fixed for the run (`agents_agent_update` refuses kind or parent on a run agent). Each job keeps a snapshot of its agent's labels, so a job's kind and parent come from the job and outlive its agent. A caller sees them only where gen\_agent\_server shows a job's labels (admins always, the shared scoped token on jobs of agents open to runners, a principal on its own jobs); a run a scoped caller starts gets a runner\_access agent, so it sees that run's. Jobs recorded before job labels keep the earlier rule: their agent's labels, else a fio table keyed by agent name. `parent` is at most 256 bytes of text.
- `agents_persona_list` entries are `{name, extends, backend, available, description}`: `backend` is the one the persona resolves to (its own, an ancestor's or the base layer's) and `available` says whether this node runs that backend.
- `agents_job_get` and `agents_job_wait` return `{job, done}`, `done` true once the job is settled. A wait that times out on a queued or running job adds a `message` saying it is still running; the caller waits again.
- `agents_job_list` entries carry their agent's `kind` and `parent`, and the list takes a `parent` filter, so a leader sees each owner's jobs together.
- Job changes go to Activity: one event per change, facility `agents`, kind `job_<status>` (`job_queued`, `job_running`, `job_completed`, `job_failed`, `job_cancelled`, `job_interrupted`, `job_lost`), subject the agent, ref the job id. fio subscribes to gen\_agent\_server's job changes and reads the change feed only to catch up (after a gap, a restart of the feed or a new run of the agent server) and every 5 s as a fallback. fio uses only cursors the server returned. If it misses more than gen\_agent\_server keeps, which takes a feed that was down, one `job_changes_skipped` event says so; a new run of the agent server, a lost cursor or a fresh start reads from the oldest change the server keeps, so each job recovered as lost is reported once, and jobs fio was tracking are read and reported if they settled. `agents_job_list` still has every job.
- Restart: named agents come back with their conversations. A job cut off by the restart is marked `lost`, reported once in Activity as lost and not replayed, and never run again. `agents_submit` and `agents_run` return only once the job is written to the job log, so an accepted job survives an abrupt stop; a job that cannot be written is refused as `unavailable` and nothing runs. If the job scheduler does not answer at all (it restarted, or fell behind past the call timeout), the call is `unavailable` with the outcome unknown: the job may still be accepted, so the caller checks `agents_job_list`, and the idempotency key stays claimed so a quick retry does not start it twice.
- `agents_agent_start`, `agents_submit` and `agents_run` take an `idempotency_key`. A repeat with the same arguments returns the first result; the same key with other arguments is a `conflict`.
- Error codes: `not_found`, `conflict`, `invalid_options`, `limit_reached`, `not_delivered`, `unavailable`, plus the common ones.
- Lineage: `agents_submit` and `agents_run` take `parent_job`, the running job the new one is delegated from. Jobs then carry `parent_job`, `root_job` and `depth` (in `agents_job_get` and `agents_job_list` entries), and the node's delegation limits apply (`max_delegation_depth`, `max_delegation_children` in config; unlimited by default). A limit is `limit_reached`; a parent that is not running is `invalid_input`. A scoped caller may name only a job a scoped caller started, and sees `parent_job` or `root_job` only when it can see that job (else null).
- Scoped principals: besides the one shared scoped token, the node can have named scoped principals, each with its own token and a gen\_agent\_server scope (`config :fio, Fio.MCP, principals: %{"cars" => %{"token" => ..., "scope" => %{"agents", "agent_labels", "personas", "session_agent"}}}`). A principal reaches a `runner_access` agent named in `agents`, carrying the `agent_labels` (for example `fio.parent` set to the owner), or a run it started; runs only the listed personas; sees jobs it created or that ran on an agent it reaches, in full only its own; and with `session_agent` set, its submits and runs while that agent works are that job's children. `agents_monitor` and `agents_agent_message` are `forbidden` to principals until gen\_agent\_server makes them scope-aware. Idempotency keys are per principal. A principal may name as `parent_job` only its own job or one of its session agent; the shared scoped token sees principals' jobs as metadata and cannot delegate from them. Activity names the principal. Principals come from config only for now; minting one per owner agent is a later step.

| Kind | Access | Can | Cannot |
| --- | --- | --- | --- |
| Leader | Admin | Everything | Nothing is closed |
| Owner | Scoped | Run tasks, read and write its own context, raise questions, read shared context | Change personas, touch another owner, change settings |
| Task | Runner | Report on itself, read the context it was given | Start agents, read other work |

**Security: same-user reads (M3 blocker).** Every session fio runs is the node's own OS user, so a session that can run commands can read anything that user can: `tokens.json`, the context key files in `<data_dir>/mcp`, gen\_agent\_server's `agents.json` (which holds the MCP tokens in Codex env) and the databases. Keys and tokens are scoped to what they unlock, but not hidden from a determined session. Claude sessions are denied `Read` of those paths, which does not cover a command they run, and Codex's `workspace_write` sandbox reads the whole disk. Closing this needs OS-level separation (a user or container per session, or a Sprite), and it blocks M3, next to phone sign-in.

### Owners

- Record: Owner `{id, name, kind: repo | project | topic, subject, checkouts, persona, agent, state, node}`.
- Tools: `owners_create`, `owners_get`, `owners_list`, `owners_update`, `owners_pause`, `owners_resume`, `owners_retire`, `owners_ask` (send a prompt to the owner and get a job back).
- An owner’s agent is started on first use and resumed after a restart, which gen\_agent\_server already does.
- `id` is `<node>/owner/<name>`. `name` is lower case letters, digits and inner dashes, unique on the node. `state` is `active`, `paused` (asks are refused, the agent keeps its session) or `retired` (the agent is stopped, the record stays). `agent` is the named gen\_agent\_server agent `owner-<name>`, kind `owner`, parent `leader`.
- `owners_ask` takes `prompt`, optional `tags` (such as `asked_by:<owner id>` for an owner-to-owner ask the leader relays), `wait_seconds` and `idempotency_key`, and returns the job. The ask is recorded with its tags and who made the call, and Activity shows both.
- Deferred (S1, 2026-12-20): a scoped principal per owner, minted when the owner is created (token handed to the owner's agent, scope selecting `fio.parent` = the owner, `session_agent` = the owner's agent so its delegations are children of its current job). Reason: the token has to reach the owner's agent and be rotated with it, and that needs a per-agent secret path in gen\_agent\_server that does not exist yet; minting tokens fio cannot hand over safely would only add secrets to store. Until then principals come from config only, all owners share the scoped token, and fio cannot tell owners apart when they call its tools: a caller's identity comes from the leader's call (`asked_by`), never from the token. An owner's agent reaches fio's MCP with the shared scoped token (see Tasks: MCP connection).

### Tasks

- Record: Task `{id, title, state, started_by, owner?, persona, provider, job, last_report, question?, options?, outputs, tags, priority, at}`. This is gen\_agent\_server’s task record plus `started_by`, `owner`, `provider` (the persona’s backend when the task started, kept because a persona can change later; shown as data; facility code never branches on it, and only Policy's provider rule reads it) and `at` (when it last changed).
- Tools: `tasks_start`, `tasks_get`, `tasks_list`, `tasks_update` (the worker’s own report), `tasks_message`, `tasks_stop`, `tasks_close`, `tasks_changes`.
- Workspace: a task for an owner with a checkout runs in a worktree of its own, made with `git worktree add --detach` at the first checkout's HEAD under `<data_dir>/tasks/worktrees/<owner>/`, and its prompt says so. Workers never share a directory or touch the owner's checkout. git runs with hooks off and with none of the node's environment beyond PATH, HOME, user and locale, so no inherited `GIT_*` variable can redirect it and no hook sees a token. A replayed start reuses its worktree only if it is still a worktree of the same repository. An owner whose checkout is not a git working copy cannot start tasks (`unavailable`). An owner without checkouts, and a task without an owner, run in the shared agent work directory. Worktrees are not removed when a task closes yet, because the worker's branch may still be wanted. A Codex task worker is limited to `tasks_update` and its alias `task_update` with `mcp_servers.fio.enabled_tools`, and both run unasked (`approval_mode="approve"`). No other fio tool is exposed to it, so no approval setting in a user's `config.toml` can widen this. A Codex owner has no such list: tools marked `readOnlyHint` run unasked under Codex's own rules, and any other tool needs an approval that `approval_policy: never` refuses. A Codex worker under `workspace_write` can edit files but cannot commit: Codex keeps every `.git` read-only, in a worktree or a plain clone alike. So fio commits for it: for a persona listed in `config :fio, Fio.Tasks, commit_for:` (the shipped config lists `codex-builder`), the prompt tells the worker to edit files only, and when the worker's report asks for `ready_for_review` fio first records the report's other fields (which checks the worker's key), commits, and only then publishes `ready_for_review`. It commits the worktree's changes (tracked and untracked) on the worktree's branch. The worktree's files are the worker's, so these git commands read `.gitattributes` only from the task's start commit, recorded as `refs/fio/start/<task id>` before fio's first commit (a worker-written one, even one fio already committed, could name a configured filter that git would run outside the sandbox; git 2.40 or later), run without system config or fsmonitor, check that the path is the top of its own worktree, and run one at a time per worktree. A failed commit unstages what it staged, refuses the report with `unavailable`, and puts the task back to `working` (or `needs_input` with the reason, when the worker's turn has ended). A detached worktree gets a new branch named `<type>/<task id>`. The subject is the task title if it is a conventional commit subject, otherwise `chore: <title>` (`chore: task <id>` for a blank title), and the body names the task, persona and agent. git uses the node user's identity. Activity records `task_committed`, `task_commit_skipped` when nothing changed, or `task_commit_failed`. Policy's provider rule alternates ordinary tasks, builds included, between the available providers.
- A task that sets `needs_input` shows up in Attention without any other step.
- `id` is `<node>/task/<task id>`, where the task id is gen\_agent\_server's (`task_<hex>`); every tool takes either. Each task keeps one named agent, `task-<hex>`, labelled `fio.kind` = `task` and `fio.parent` = its owner (or `leader`), so it can stop on `needs_input` and resume on `tasks_message`, also across a restart. `owner` is an owner's name, checked when the task starts; `started_by` is the caller (`admin`, `scoped` or a principal name: under the shared scoped token an owner's own session shows as `scoped`).
- **Worker report.** gen\_agent\_server gives the worker a per-task report key in its first prompt, and with `task_report_tool` set to `tasks_update` that prompt names fio's tool. `tasks_update` (and its alias `task_update`) needs the key from scoped and runner callers and passes it through to gen\_agent\_server, which checks it against the task's. fio keeps no copy of it. A wrong key is `not_found`, as for a task the caller cannot reach. So a worker holding the shared runner token reports on its own task and no other. Admins report without it. fio calls `task_update/2` as admin, because task agents have no runner access and gen\_agent\_server's runner role would not reach them; requiring the key first is the check gen\_agent\_server leaves to an embedding application. Each start has its own start key, whose hash names the row written before the start, the task's label `fio.start`, its Policy decision and its worktree. A report that arrives before the start returns binds that row through the label.
- `persona` is optional: without one, Policy's `provider` rule chooses it at `task_start` (see Minimal Policy), and `policy_check` explains the choice. `provider` is that persona's backend at the start. A repeat of an idempotent start that already succeeded returns the first task without asking Policy again.
- **MCP connection** (owners and workers). An owner's agent is connected to this node's MCP endpoint with the scoped token, a task's worker with the runner token. How a backend is given an MCP server is configuration (`config :fio, Fio.Agents, connect:`), not facility code. The shipped entries put the token in a 0600 file or in secret options, never in an option an admin reads back.

### Context

- Record: Entry `{id, scope: node | owner | task, scope_id, kind: plan | decision | finding | note | fact, text, author, revision, at}`.
- Tools: `context_put`, `context_get`, `context_list`, `context_search`, `context_brief` (the pack an agent is handed when it starts work in a scope), `context_changes`.
- Context holds what is known and decided. How work must be done lives in Policy (Josh, 2026-12-18).
- Storage (Josh, 2026-12-20): split. fio's database is the live store for every entry. Durable entries (`decision`, `plan`, `fact` at node or owner scope) are also written as Markdown to a configured context repository in its layout format (joshrotenberg/context `standards/context-repo`), as `proposed` where the kind has a status; the repository wins for mirrored entries. The repository is optional, and fio and taccuino share it through the files alone.
- Rule from the facilities design, unchanged: a session is disposable and context is not. A task started by an owner gets the owner’s brief without being re-told.
- Access (S2 slice 1). Node scope: everyone reads, only admins write. An owner reads node scope, its own scope and the task scope of its own tasks, and writes its own scope. A task reads node scope, its owner's scope and its own, and writes its own task scope. Admins read and write everything. Named scoped principals are refused, as for Tasks.
- **Context keys** (S2 slice 1). Owners share the scoped token and workers the runner token, so the token cannot say who is calling. fio issues each owner session and each task a context key, and a scoped or runner call to `context_*` is refused without one. The key fixes the caller's scope and id: an owner key means `owner/<name>`, a task key `task/<id>`. fio stores only its hash. The key travels with the session's MCP connection as the request header `x-fio-context-key`, never in a prompt: Claude sessions get it in a per-key 0600 `mcp_config` file next to the bearer token. Codex sessions get a launcher as `binary` that reads a per-key 0600 file into `FIO_CONTEXT_KEY` at spawn, named by `mcp_servers.fio.env_http_headers`, so the key is never in an agent's saved options. The files live in `<data_dir>/mcp`, outside any worktree, and are deleted when the key is revoked. The key is not in prompts, jobs, reports or Activity, and the model is never handed it. An owner's key is issued when its agent is created, and a new one is installed when it rotates or changes persona: the old key is revoked only once the agent holds the new one, and the agent's other options are kept. An owner agent without a live key (from before keys, or one whose key was lost) gets one on its next ask without a rotation. Retiring an owner revokes its keys. A task's key is issued at its start, works from the worker's first turn (fio finds the task by its start label before the start row is bound), and is revoked when the task closes. A task only ever holds its own key. A scoped caller's owner comes from its key: `tasks_start` starts tasks only for that owner, and `owners_rotate` rotates only that owner. (Leader, 2026-12-20: the key moved from the first prompt to the connection, because gen\_agent\_server stores fio's prompts with the job and could not redact a key there.)
- `context_put` creates an entry, or with `id` writes a new revision of it (optionally checked against `revision`, else `conflict`). Text is at most 16 KiB. `context_search` is plain text over the database. `context_changes` without a cursor returns a snapshot of the entries the caller can read and a cursor; with one, the changes after it in order, each once. Changes are kept for 7 days (`config :fio, Fio.Context, retention_ms:`); a cursor from before that answers `resync_required`.
- Briefs (S2 slice 2). `context_brief` is computed on every call, never stored: node entries, then the owner's, then the task's, newest first, within `config :fio, Fio.Context, brief_bytes:` (default 12000), and a cut is announced with the number of entries left out. Headings and the notice count toward the cap, and the cut count includes entries past the 200 read per layer. Layer headings are level 3 and each entry's text is quoted, so an entry cannot open a section of the prompt around the brief. `context_put` refuses text that contains a live context key, so a key never reaches a brief. A task's first prompt carries the Policy brief, then `## What is known` with the node's and its owner's entries (node only for a task without an owner), then `## The task` and the prompt, so an owner does not restate what Context holds. The brief is rendered once per start key and kept with the start row, so a retried start sends the same prompt; a different request with the same key renders it again. An admin start may name the owner by fio's full id for it (`<node>/owner/<name>`). Another owner's entries never appear.
- **Mirror** (S2 slice 4). With `config :fio, Fio.Context.Mirror, path:` (or `FIO_CONTEXT_REPO`) naming a clone of a context repository, durable entries are also written there; without it nothing is mirrored and results show `mirror: null`. What mirrors: kinds `decision`, `plan` and `fact`, at node scope and in the scope of owners of kind `project` or `topic` (`owner_kinds:`). Repo owners do not mirror, because a decision about one repository belongs in that repository. The configuration is per node, so a work node and a personal node never share a repository.
  - Files follow the repository's layout standard (`standards/context-repo`). A decision is `decisions/YYYY-MM-DD-<slug>.md` with `status: proposed` in the repository's decisions format: `## Context` (who proposed it, the scope and owner, the source entry), `## Decision` (the entry's text) and `## Consequences` ("Not yet recorded." until someone writes them), plus a row in `decisions/README.md`. A rewrite replaces only the title, front matter and Decision section, so edits to the other sections stay. A plan or fact is `notes/<topic>/<slug>.md` with `status: note`, plus a row in `notes/README.md`; the topic is the owner's name, or `node_topic:` (default `fio`) for node scope. Front matter has `title` (the text's first line), `status`, `updated` and, for owner scope, `scope: project:<owner>`. Commits use the clone's own git identity and a conventional message (`docs(decisions): propose ...`, `docs(notes): ...`), with no AI attribution.
  - Each mirrored entry has a row with its state (`pending`, `committed`, `pushed`, `conflict`), path, the revision last written, and the file's status. `context_*` results carry it as `mirror`. A sync runs on a timer (`interval_ms:`, default 60000): fetch and rebase onto the remote branch, read edits back, write pending revisions and commit, then push. A push failure leaves rows `committed`, is reported in Activity once per failure streak and is retried; `context_put` never waits on the repository. Pending rows survive a restart.
  - The repository wins. In a rebase conflict the repository's version of a file is kept, and an entry whose file conflicted is marked `conflict` and reported. An index row lost that way is added again. An edit made in the repository to any mirrored kind (the text under `## Decision`, or a note's body), while the file is still `proposed` or `note`, becomes the entry's next revision, by author `repository`, and fio's later edits apply on top. Once a file's status is no longer `proposed` or `note` (Josh adopted it), fio stops writing it: a queued edit is dropped and reported in Activity. fio never writes anything else in the repository.
  - The clone is fio's alone. git runs as for task worktrees (no hooks, no fsmonitor, no system config, a scrubbed environment that keeps only `SSH_AUTH_SOCK` for the push) and with attributes from the empty tree, so no filter runs. fio records the commit it last left the clone at and refuses to sync (reported in Activity) when the clone has staged or changed tracked files or commits it did not make. No path fio reads or writes may be, or pass through, a symlink, or leave the clone. Repository edits get the same size and context-key checks as `context_put`, and apply only if the entry is still at the revision read, so no newer revision is lost. A decision's text is read between its first `## Decision` and its last `## Consequences`, so a heading inside the text does not cut it. A file with no status, or another status than its section's (`proposed` for a decision, `note` for a note), is not written; only top-level front matter counts, and two top-level `status` keys make a file unwritable; the repository's own front matter keys are kept on a rewrite. Before each push, the whole outgoing range is checked file by file against the fetched upstream: each changed file must be a section index or an entry file of this repository whose entry still qualifies and whose upstream status still takes fio's edits. If an entry fails, fio's unpushed commits are rebuilt from the upstream tip without it and checked again, and the drop is recorded only once the rebuilt range passes; any other file stops the push. Fetch and push use one URL (`url:` in the configuration, else `remote.<name>.url`), and before any fetch fio refuses a clone whose URL differs from the one it was first synced with, or one an `insteadOf` or `pushInsteadOf` rule rewrites. The outgoing range is every path any outgoing commit touches, not only the tip's net change. Only fetch and push get `SSH_AUTH_SOCK`. The push goes to the remote's configured `url` itself (a `pushurl` does not apply), with `--no-follow-tags`, to `refs/heads/<branch>`. fio commits only the paths it names, and never a destination that exists untracked. Pathspecs are literal. Read-back imports a repository edit only while the file still takes fio's edits and the entry still mirrors there; a decision file whose Decision section fio cannot find is not rewritten. The clone must be the top of its own work tree, and `node_topic` one path component. An entry that no longer qualifies, or whose kind moved to another section, stops being written. A first write looks for a file fio already made for the entry (by the entry id it names) before making one. Rows belong to one repository, by remote URL; pointing the clone elsewhere starts them over. An unresolved rebase is aborted and the entries marked `conflict`.
- Codex tool lists (S2 slice 1). A task worker's `enabled_tools`: `tasks_update`, `task_update`, `context_put`, `context_get`, `context_brief`. An owner's: `nodes_self`, `owners_get`, `owners_rotate`, `tasks_start`, `tasks_get`, `tasks_list`, `tasks_message`, `tasks_stop`, `tasks_close`, `agents_job_get`, `agents_job_wait`, `policy_brief`, `policy_check`, and every `context_*` tool except `context_changes`. Each listed tool has `approval_mode="approve"`, so an unattended turn can call it; nothing unlisted is exposed.

### Activity

- Record: Event `{seq, at, node, facility, kind, subject, summary, ref}`. Append only.
- Tools: `activity_tail`, `activity_changes` (snapshot, then pages after a cursor), `activity_now` (what is running this moment).
- Every facility writes here. The screens’ live updates and the morning digest both read from it.
- `activity_changes` has the `context_changes` contract: without a cursor, the latest events (a page) and a cursor; with one, every later event once, in `seq` order, a page at a time; `resync_required` for a cursor older than retention. Retention is `config :fio, Fio.Activity, retention_ms:` (default 30 days); pruning never removes the newest event, and the highest pruned `seq` is stored so the check holds across restarts.
- `activity_now` reads live state, not the log: queued and running jobs, working tasks, owners with an ask in flight, and whether the context mirror is syncing.
- Reading Activity writes no event (no `tool_call` for `activity_*`), so a reader's cursor can reach the end.
- Every event's `summary`, `subject` and `ref` is redacted before it is stored: credentials in URLs become `[redacted]@`, and key-like tokens (`fck_...`, bearer tokens) become `[redacted]`.
- System records a check that starts failing (`check_failing`) or recovers (`check_recovered`), not every run. The mirror records each push (`mirror_pushed`); a handover note reaching its fresh session is `handover_delivered`.

### Attention

- Records: Ask `{id, from, question, context?, options, if_unanswered?, answer?, state, at}`, Gate `{id, from, action, context?, risk, if_unanswered?, state, decided_by?, at}`.
- `at` is when it was raised; it orders the list. `context` is what the decision is about, at reading weight. `if_unanswered` says what happens if you never answer (“it waits”, “work continues, the ADR waits”). The first of an Ask’s `options` is the recommended one. (Added for the Needs-you screen, package E.)
- `attention_list(state: open | settled | all, kind?, limit?)` returns `{items}`. `open` (the default): open Asks and Gates in one list, each with `kind: ask | gate`, questions before approvals and the oldest first within each (`kind` is open, and the order is defined per kind; other kinds sort after gates). `settled`: answered, dismissed, approved and rejected items, newest settled first, so an owner can read its outcomes. Settled items stay.
- Access: `attention_list` and `attention_ask` for admins and owners (scoped token with the owner's context key); an owner lists only its own items, also after it rotates. `from` comes from the caller's key (`owner/<name>`) or is `admin`, never from arguments. `attention_answer`, `attention_dismiss`, `attention_approve` and `attention_reject` are admin only; the leader answering on Josh's word is Policy. An Ask may have no options (a free-text answer). Settling an item that is not open, or with the wrong verb for its kind, is `conflict`. A Gate requires `risk`. `attention_ask` takes an `idempotency_key` (per caller; a repeat with another request is `conflict`). Named principals are refused until owners get their own. Every raise and settle is an Activity event (`attention_raised`, `attention_settled`), committed with the change, carrying metadata only (who, kind, id, state; never the question, action or answer text), and a `{:attention, change}` broadcast after the commit.
- Tools: `attention_list`, `attention_ask`, `attention_answer`, `attention_dismiss`, `attention_approve`, `attention_reject`.
- Automatic items: fio raises items from `from: fio` with a `source` and `subject` (one open item per pair, so a repeated condition never adds a second) and the `owner` it concerns, which the owner lists with its own. They close as `resolved` (`decided_by: fio`) when the condition clears.
  - `task`/task id, an Ask: a task that reports `needs_input` with a question. It carries the question and options and is bound to that question. `attention_answer` sends the answer with `tasks_message` and `expected_question`; a task that moved on refuses it (`conflict`), and a failed send leaves the item open with its `error` and records `attention_delivery_failed`. A question already answered or dismissed is not raised again. fio reconciles task items with the tasks at boot and every minute, so a task already waiting, or stopped without fio seeing it, reaches the list. An answer by any other allowed route closes it as `answered`. It resolves when the task leaves `needs_input`, stops or closes, and a new question replaces it.
  - Alerts (kind `alert`, a `message`, sorted after gates): `task_commit`/task id when fio could not commit a Codex worker's changes (resolves on a commit, stop or close), `mirror_conflict`/entry id (resolves when the entry is pushed again) and `mirror_sync`/repository when a sync, fetch or push fails or is refused (resolves on the next successful push). Every stored field is redacted like Activity, and the mirror's subject is a digest of its URL. One commit failure is one item: the task's question when the task is back in `needs_input`, an alert when it is back to working.
- `tasks_message` is for admins and the task's own owner (scoped token with its owner key), and takes an optional `expected_question`: the send happens only while the task waits on exactly that question. gen_agent_server checks it in the same call that sends (`task_message` with `expected_question`, since 7275b8d), so a report that lands in between cannot let the answer reach a newer question; such an answer is never queued (`unavailable` while the running turn cannot take it).
- The signal is derived and never stored, as in custode’s design 007: one signal per owner, the first that applies of needs answer, approval, failing check, budget reached, stalled, working, paused, scheduled, quiet. A question outranks an approval, and the oldest unanswered item sorts first. `owners_get` and `owners_list` return it as `signal`: `needs_answer` (an open ask from the owner or for it), `approval` (an open gate), `failing` (an open alert for it), `working` (an `owners_ask` in flight or a working task), `paused` or `quiet`. Budget, stalled and scheduled have no source in fio yet.

#### Suggestions (open design item)

An idea from Josh (2026-12-19), not yet designed. Sessions notice things while they work: a missing owner, a recurring failure, a better way to do something, a change another project needs. They should be able to put that forward as a suggestion that bubbles up to Josh, instead of acting on it or forgetting it.

- Probably a third Attention kind alongside Ask and Gate: no decision is pending, so it never blocks anyone. It can be accepted (and usually becomes an ask to an owner, a task or a Policy rule), declined or snoozed.
- One known case: when an owner needs a repository that has no owner, it suggests creating one (see One leader across projects).
- Open questions:
  - **Hierarchy.** Who may suggest, and to whom. For example: tasks suggest to their owner, owners to the leader, and only the leader to Josh, so each level filters and merges what comes up from below.
  - **Throttling.** Josh doesn't want everything suggesting all the time. Options include a budget per session or owner, deduplication, a minimum confidence, batching into the digest (M5), and Policy rules that tune it per owner.
  - **Memory of declines.** A declined suggestion shouldn't come back unchanged. That probably means Context keeps declined suggestions.
  - **Where it shows.** The Needs-you screen, the digest, or both.

### Policy

The one home for standing rules (Josh, 2026-12-18). No other facility, persona or skill hard-codes a rule; a persona says only who an agent is. Shape proposed and agreed in principle; details to settle when it is built.

- **One rule set by default** (Josh, 2026-12-19). This is a guarantee. Every leader, owner and task in every project works from the same rules and working style unless Josh says otherwise for a specific scope. The node scope holds the default, and an owner or task-kind rule exists only as a deliberate, recorded override (`source` says who set it and why). A repository's AGENTS.md or CLAUDE.md adds project facts but does not change the working style. Where it conflicts with a node rule, the node rule wins and `policy_check` reports the conflict, so nothing drifts silently. `policy_list` shows every override in force, so differences between projects are visible, not accidental.
- Record: Rule `{id, scope: node | owner | task-kind, scope_id?, kind: instruction | mechanical, hook?, match?, text? | effect?, enabled, source, revision}`.
- Two kinds of rule:
  - **Instruction**: text an agent is given. Layered node, then owner, then task, on top of the repository’s own AGENTS.md or CLAUDE.md, which is read as an input and never overwritten. The result is written into the session’s instructions at `agent_start`.
  - **Mechanical**: applied by fio at a hook point; the agent never has to remember it. Example: `{hook: task_start, match: {kind: review}, effect: {provider: other_than_parent}}`.
- Hook points, the only places rules act:

| Hook | Rules that act there |
| --- | --- |
| `agent_start` | Assemble and write the instructions |
| `task_start` | Choose persona and provider: alternate Claude and Codex, the other provider reviews |
| `job_settled` | Follow-ups, such as a review task for a write job |
| `tool_call` | Act, ask or off for a kind of action, with per-owner overrides |
| `session_rotate` | When a long-running session rotates (see below) |

- With one backend, provider rules fall back to the same provider in a fresh session.
- Tools: `policy_list` (everything in force and where it came from), `policy_get`, `policy_set`, `policy_disable`, `policy_check` (what applies to a given hook and subject), `policy_brief` (the instructions a session in a scope would get).

#### Minimal Policy (stage two, S1)

What S1 builds, and what waits for the full Policy:

- **Scopes and hooks.** Node and owner scopes only (task-kind waits). Hooks: `agent_start` and `task_start`; `session_rotate` is declared so a rule can name it, and acts once rotation exists. `job_settled` and `tool_call` wait.
- **Rule ids** are `<node>/rule/<name>`. `policy_set` creates a rule or replaces it (its `revision` goes up). A rule outside the node scope is an override and needs a `source` that says who set it and why. `policy_list` marks overrides.
- **Built-in rules**, created on first use with `source: built-in`, editable like any other:
  - `instructions` (node, instruction, `agent_start`): the node's working rules, from `config :fio, Fio.Policy, instructions:`.
  - `provider` (node, mechanical, `task_start`): effect `{ordinary: alternate, review: other_than_reviewed}`.
- **Instructions at `agent_start`.** The brief is the repository's AGENTS.md (else CLAUDE.md) from the owner's first checkout that has one, read and never written (a regular file only, not a symlink, at most 64 KiB of UTF-8, and the opened file must be the one checked; a checkout counts as its real path and only if it is a git working copy: a `.git` directory with a valid HEAD, or a `gitdir:` file. A swap of a path component between resolving and opening is not closed, since that needs a directory-relative open Erlang does not offer), as project facts, followed by the node rule and any owner override as working rules that win where they conflict. Facility code cannot set a session's system prompt without naming a backend option, so the brief opens the session's first prompt instead: a task's prompt, and an owner's first ask after its agent starts. Conflict detection between the repository file and node rules waits for the full Policy.
- **Persona and provider at `task_start`.** A task started without a persona gets one from Policy: `config :fio, Fio.Policy, personas: %{"build" => [...], "review" => [...]}` lists the personas for each role, and the rule picks the one whose backend it wants among the usable backends: enabled here, and not failing `system_doctor`'s check (CLI installed and signed in; a backend with no check counts as usable). The decision names any backend it left out and why. `alternate` takes the backend the last ordinary task did not use; `other_than_reviewed` takes a backend other than the one that ran the task named by the `review_of:<task id>` tag. With one backend, both fall back to it, and the review runs in a fresh session (every task has its own agent). An explicit persona is kept, and the decision says so. Each decision is recorded with the task, and `policy_check` explains it.
- **Owner overrides** of the provider rule use the same effect keys, with `persona:<name>` as a value to pin a persona. Rules are chosen per role: an owner rule that sets the role, else a node rule that sets it, else the node rule with the role's default.
- **Decisions** are recorded before the task starts and tied to it once it exists. Starts are serialized so alternation reads the latest decision. A reused idempotency key with a different request is refused with `conflict`.
- **Repeated asks.** An owner ask made with an idempotency key records that key, and a repeat returns the first ask and job without sending the prompt again, since a repeat that started a new session would carry a different brief.

### Session rotation

Long-running sessions, the leader and owners, rotate themselves (Josh, 2026-12-18). It is the same handover as the leader flip: the session is disposable, the context is not.

1. A trigger fires: a Policy rule at `session_rotate` (context use, tokens, age or turns over a threshold), the agent asking for it, or a person or the leader calling it.
2. The outgoing session writes a handover note to Context in its scope: what is in flight, open questions, next steps. (An owner's note is a Context entry since S2 slice 3; a named agent's stays in `handovers` until Context has an agent scope.)
3. fio starts a fresh session for the same named agent, with the Policy brief, the Context brief (once Context lands) and that note.
4. The old session ends. Running jobs finish under it or are marked lost, as for a restart.

Tool: `agents_rotate` (or `owners_rotate` once Owners exists). Rotation is recorded in Activity.

**Ownership epoch** (leader, 2026-12-20). Each owner has an integer `epoch`, starting at 1. Each ask is stamped with the epoch it was sent in. `owners_rotate` raises the epoch by one, and Activity records each bump.
- An answer that settles from an older epoch is kept and shown with `stale: true`. It is never dropped.
- `owners_rotate` refuses with `conflict` while an ask of the current epoch is in flight, unless `force: true`.
- A forced rotate cancels nothing. Following step 4, in-flight jobs finish under the old session and settle as stale, or are marked lost if the old session ends first, as after a restart.
- There is no fencing token on writes yet: owners call fio's tools with the shared scoped token, so a token could not tell an old session from a new one anyway. It is deferred to the per-owner principal (Owners: deferred).

**How S1 builds it:**
- A named agent has one session at a time in gen_agent_server. So the session is reset (`reset_session`) when the old epoch's asks have all settled: right away if none are in flight, otherwise at the next ask after they settle. An ask that arrives while old-epoch jobs still run is refused with `conflict` and names them.
- An owner's handover note is a Context entry: kind `note`, owner scope, marked `handover: true`. Its `handovers` row keeps the delivery state (epoch, `applied_at`, the carrier job, `delivered_at`) and the entry id, so an in-flight note is never lost. A named agent's note stays in `handovers` (with its text) until Context has an agent scope. Owner rows from before were moved into Context by migration. Briefs leave handover notes out: the owner's next session gets the Policy brief, the owner's Context brief and then the note, and a task never reads it: not in its brief, nor through `context_get`, `context_list`, `context_search` or `context_changes` (change rows carry the flag). The note is delivered under its entry's latest author. `owners_get` shows the latest note (its text only to admins).
- The new session's first prompt opens with the Policy brief, the instruction rules at `session_rotate`, and the note. The note counts as delivered once the job that carried it completes. If that job fails, is cancelled or is lost, the next prompt carries the note again. `owners_get` shows the note to admins only.
- Only admins and the shared scoped token may rotate an owner. A named scoped principal has no owner scope yet. An agent of the owner's name that the owner did not start is never reset, and the epoch bump, the note and the Activity record are written in one transaction.
- The trigger is manual: a person or the leader through `owners_rotate` (admin), or the owner's agent asking (scoped; owners cannot be told apart yet, so Activity records the caller as `scoped`).
- `agents_rotate` does the same for a named agent that no owner holds and that is not a task's worker. It has no epoch, refuses while the agent is busy, and its note opens that agent's next submitted prompt.

### Conversation

- Records: Thread `{id, with: leader | owner}`, Message `{id, thread, from, text, at, refs}`.
- Tools: `conversation_post`, `conversation_list`, `conversation_threads`, `conversation_changes`.
- Not needed while the leader is an outside session, because that session is the conversation.

### Schedule

- Records: Trigger `{id, kind: time | interval | event, spec, target, prompt, enabled, next_at}`, Sensor `{id, source, last_value}`.
- Tools: `schedule_create`, `schedule_list`, `schedule_update`, `schedule_enable`, `schedule_disable`, `schedule_run_now`, `schedule_next`.

### Nodes

- Record: Peer `{name, url, token, last_seen}`.
- Tools: `nodes_self`, `nodes_peers`, `nodes_join`, `nodes_leave`, `nodes_call` (call a named tool on a peer), `nodes_delegate` (start a task on a peer or ask one of its owners).

### System

- Tools: `system_settings_get`, `system_settings_set`, `system_doctor`, `system_usage`, `system_spend`, `system_update` (pull, build, load or restart, report back), `system_restart`.
- This is where “fio builds fio” lives. The health check says plainly when a provider is logged out, because custode’s silent stall in September came from exactly that.
- `system_doctor` returns `{status: pass | fail, backends, checks: [{name, status: pass | fail | unknown, message}]}`. It has one check per agent backend the node has (`backend:<name>`): the backend's command line tool is installed and logged in, asked without starting a turn. Checks are configured by backend name, so no facility names a provider; a backend with no check is `unknown`. Any failing check fails the status, and the smoke page shows it.

## Where each piece lives

Rule (Josh, 2026-12-18): if it is general purpose enough it goes into gen\_agent\_server, and if it is fio specific it goes in fio. This extends the test already written in gen\_agent\_server’s layering note: every agent needs it (gen\_agent), every multi-agent host needs it (gen\_agent\_server), or it encodes one team’s choices (the user, here fio).

fio is an umbrella in spirit. Every facility is written so it could be lifted out as its own gen\_agent package, but it starts inside fio and moves only when a second consumer wants it. Separate packages from day one would mean a release and a version bump between fio and each fix to itself.

| Piece | Lives in | Why |
| --- | --- | --- |
| Running agents, personas, jobs, usage | gen\_agent\_server | Already there |
| Scoped access, job lineage, labels on agents | gen\_agent\_server | Any host with more than one tier of agent needs them |
| Task records | gen\_agent\_server | Already there as experimental; fio’s Tasks is a thin layer over it |
| Context | fio, a candidate to lift out | Useful to any host, but its shape should be proven in use first |
| Activity | fio, a candidate to lift out | Same |
| Schedule | fio, a candidate to lift out | Same |
| Owners, Attention, Policy, Conversation | fio | They encode how you work with your agents |
| Nodes, System, screens | fio | They are the product |

## Conventions every facility follows

These are what let several sessions build facilities at once without colliding.

| Topic | Rule |
| --- | --- |
| Module | `Fio.<Facility>` is the only public module. It takes and returns plain data: strings, numbers, booleans, lists and maps |
| Tools | Declared next to the function they call, with an input and output schema. The MCP server is generated from the declarations, so a tool cannot drift from the core |
| Names | `<facility>_<verb>`, lower case. The agents tools keep gen\_agent\_server’s names under the `agents_` prefix |
| Results | `{ok: true, ...}` or `{ok: false, error: {code, message}}`. Error codes are a fixed list per facility, plus `invalid_input`, `forbidden` and `internal` for all. Over MCP a success is structured content checked against the tool's output schema, and an error is an `isError` result whose text is the error JSON (MCP checks no schema on errors). One exception: arguments that miss a required key or break the input schema are refused by the MCP layer before the tool runs, as an `isError` result with a plain text message. Unexpected failures are `internal` with a fixed message; details go to the node log only |
| Change feeds | Any `*_changes` tool returns a snapshot and a cursor first, then pages after the cursor, and says `resync_required` when the reader fell behind. This is gen\_agent\_server’s pattern |
| Idempotency | Any tool that starts something takes an `idempotency_key`. A repeat returns the first result. Keys are kept for a configured time (24 hours by default), then a repeat starts the work again |
| Access | Each tool lists which of admin, scoped and runner may call it. Reads for lower levels leave out free text they should not see |
| Events | Every write appends to Activity and broadcasts on PubSub. Screens subscribe; they never poll. The topic is the facility’s name (`"attention"`) and the message is `{:<facility>, change}` (`{:attention, change}`), as Activity does. A screen treats a message as “something changed” and re-reads through the facility’s public functions |
| Tests | Each facility has tests that run with a fake backend and make no provider calls |
| Docs | One tool reference, `docs/fio2/tools.md`, generated from the tool declarations by `mix fio.tools`, with a section per facility. CI fails when it is out of date |

## Storage

- One SQLite database per node, through Ecto. Backup is one file.
- custode’s rule carries over: records the machine queries live in the database, and text written once for an agent or person to read lives in files.
- gen\_agent\_server keeps its own state file, job log and task store at first. Moving them into the node’s database is a later choice, made only if two stores cause real trouble.
- Everything needed after a restart is on disk before the call returns. A Sprite that sleeps loses memory, and a self-update restarts the node.

## Screens

LiveView, daisyUI and Tailwind without a Node build step, as custode does. Each screen reads one or two facilities.

| Screen | Mockup | Reads |
| --- | --- | --- |
| Everything | Design C main | Conversation, Attention, Tasks (the side pane) |
| Owner thread | Stream thread | Conversation, Owners, Tasks, Context |
| Tasks and run trace | Run trace | Tasks, Agents |
| Needs you | Needs-you inbox, decision | Attention, Activity (recent) |
| Shared context | Shared context | Context |
| Nodes | Where work runs | Nodes, Agents |
| Schedules and rules | Schedules and rules | Schedule, Policy |
| Settings and health | Not drawn yet | System |

The mockups still say “stream” where this doc says “owner”. I’ll rename them on the canvas when the design settles.

- Screens read facilities through `FioWeb.Sources` (`config :fio, :screen_sources`). Everything and Needs you read the real Attention, Tasks, Owners and Activity; Conversation has no facility yet and its sample records stand in. The nav shows each owner's derived signal.
- Needs you shows asks (an option button each, or a free-text field for an ask with no options), gates (approve, reject) and alerts (dismiss). A settle from a screen goes through the admin path, as the tools do, and is recorded as `decided_by: screen`.
- Until M3 sign-in, the boundary is the loopback bind, the Host check and an Origin check on every screen request, the first GET included (an `Origin` must name the node itself or an allowed origin), plus LiveView's CSRF session. When `FIO_BIND` is not loopback, the screens are read-only: they draw no settle controls, and the screen source refuses a settle whatever the page sends.

## Work packages

The build has two stages. In stage one, outside sessions build the skeleton and the agents facility. In stage two, fio builds the rest of itself, with your ordinary Claude or Codex session as its leader.

The build itself runs in fio's shape (Josh, 2026-12-18): the project session is the leader, each subject has a long-running local session as its owner, and reviews and spikes are tasks. Once the agents facility can hold an owner, that owner moves into fio with its notes. The handoff brief has the steps.

### Stage one: built by outside sessions

| Package | Scope | Needs | Done when |
| --- | --- | --- | --- |
| A. Skeleton | Park the old fio on a branch. New Phoenix app, node identity, database, the facility template with tool declarations, the generated MCP endpoint with tokens, a minimal Activity (append and tail), fake-backend test setup, checks in CI, a release that runs on the laptop | Nothing | A tool call from an ordinary session reaches the local node and appears in the activity tail |
| B. Agents | Embed gen\_agent\_server. Expose its tools under `agents_`. Add kind and parent to agents. Wire the three access levels. Provider login shown in the health check. Personas for Claude and Codex builders and reviewers | A’s template | From your session, a Claude task and a Codex review both run through fio, and a restart in the middle loses nothing |
| C. Upstream | In gen\_agent\_server: scoped runner access and job lineage | Nothing | Released, and B uses the release |
| D. Plugin | `mix fio.init` installs the fio plugin for Claude Code and Codex, pointing at a node, with a skill that teaches the leader role | A’s endpoint | A fresh session with the plugin can list agents and run a task with no hand-holding |
| E. Screen shell (optional) | Layout, navigation, theme and the Everything and Needs-you screens on fake data | A | The shell works at phone width |

A goes first and alone, because it fixes the template the others build on. B, C, D and E can then run in parallel, one session each. The seams between them are the facility template and the tool declarations, which is why A must land those before anything else starts.

### Stage two: built through fio

In the order I’d take them. Each is one owner-sized job for fio, reviewed by the other provider.

| Order | Package | Why here |
| --- | --- | --- |
| 1 | Owners and Tasks, minimal Policy, session rotation | fio needs an owner for its own repository before it can steward itself properly. Tasks need the provider rules (alternate, cross-review) from the start, and owners need rotation to run for long |
| 2 | Context | Owners and tasks start sharing what they know instead of being re-told |
| 3 | Activity in full, and Attention | You can see what is happening and what needs you |
| 4 | Screens for 1 to 3 | The phone becomes useful |
| 5 | System: settings, self-update, restart | fio can ship its own fixes end to end |
| 6 | Conversation, and a leader fio runs itself | The outside session becomes optional |
| 7 | Policy in full, and Schedule | It acts within rules and speaks first |
| 8 | Nodes | A second node joins |

### What each session is handed

- This doc, with its package’s row and the conventions section.
- The facility’s section above for records and tools.
- The custode or gen\_agent\_server module to lift from, by path.
- The rule that tool names and record shapes change only by editing this doc first.

## Milestones

| Milestone | Packages | What you can do when it is done |
| --- | --- | --- |
| M0 Skeleton | A | Reach a local node from an ordinary session |
| M1 Agents | B, C, D | Run Claude and Codex work through fio from an ordinary session. **fio takes over here** |
| M2 Owners, tasks, context | Stage two 1 and 2 | Tell fio’s own owner to fix a fio bug; it runs a task, the other provider reviews |
| M3 See it | Stage two 3 and 4 | Watch activity and answer what needs you, from your phone. The node moves to a Sprite here |
| M4 Its own leader | Stage two 5 and 6 | Talk to fio in fio, and have it update and restart itself |
| M5 Speaks first | Stage two 7 | Get a digest and scheduled checks, within act and ask rules |
| M6 Peers | Stage two 8 | Delegate from the laptop node to an owner on the Sprite node |
| M7 Live on it | None | Do a week of real work on it, then choose what is next |

### Where fio takes over

At the end of M1, on your laptop, before any Sprite is involved. From then on the work is done by agents that fio runs, led by your ordinary session with the fio plugin. That is early on purpose: custode’s design note 010 counted about eight restarts that never became a daily driver, and the surest guard is that fio is in daily use, on itself, before most of it exists.

The second handover is M4, when fio’s own leader replaces the outside session.

## Later (not scheduled)

Ideas from Josh (2026-12-18) that the facility and backend shapes must not rule out. None of them is in a package yet.

| Idea | What it means for the design now |
| --- | --- |
| REST API backends (OpenAI, Anthropic) for tasks, maybe owners | A persona names a backend, not only a command line tool. Nothing assumes a session has a working directory, a checkout or a CLI login. The leader may stay CLI only |
| Model facilities, such as [TypeSafe's Jev](https://typesafe.ai/blog/jev-1-16) for in-software decisions | A facility may wrap an outside model as tools that any session can call when useful, within a spend budget per caller. Budgets and spend go through System, so such a facility needs no special path. This is an external facility, so it waits until the "nothing external" rule is lifted |

## Open questions

| Question | Status |
| --- | --- |
| Is Owners its own facility? | Settled: its own, but thin |
| One conversation across nodes, or one per node? | Settled: one per node. Nodes are aware of each other, not identical |
| How does the phone sign in? | Settled: a token per device, and it can wait. An outside leader with Remote Control covers the phone for now |
| How are sessions kept from reading the node's secrets? | Open, blocks M3: sessions run as the node's user and can read its tokens and keys (Agents, Security) |
| Does gen\_agent\_server keep its own stores? | Settled: yes at first |
| What happens to a running job during a self-update? | Settled: it finishes or is marked lost and reported. Hiccups are expected and sessions recover well |
| Toolchain | Settled: the latest stable Elixir and OTP |
| When does a Sprite come in? | Settled: not during bootstrap. Proposed for M3 |
| How does the leader flip between outside and inside? | Open. Proposal above |
| How much of custode’s code ports, and how much only its design? | Open. Decide per module in each package |
| How does a Sprite that sleeps run schedules? | Open. Settle in M5 |
| How do suggestions bubble up without noise? | Open. See Suggestions under Attention |
