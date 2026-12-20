# fio 2: session briefs for stage two

Stage two is built through fio. Each brief below is one owner-sized job: an owner session runs it, uses fio's own `agents_` tools for tasks where it can, and every pull request is reviewed by the other provider before the leader merges it.

The shared rules in [briefs.md](briefs.md#shared-rules-for-every-session) still apply, with these changes and additions:

- **Gates.** `mix quality`, `mix quality.types` and `scripts/release-smoke` (AGENTS.md, Gates). CI runs the same commands.
- **Review.** When a pull request is ready, the owner tells the leader. The leader has the Mac review track run secondo on it (the other provider reviews in a fresh session with no shared context; when only one provider is available, a fresh session on the same provider reviews and the Review section says so), and the owner addresses the findings. The pull request records the review in a Review section, then the leader merges.
- **Tool surface.** Every pull request that adds or changes a tool regenerates `docs/fio2/tools.md` and has a "Tool surface" section. Josh reviews the tool surface regularly.
- **Design first.** Records and tools come from `design.md`. Where this brief and the design disagree, the design wins: stop and report it.
- **Standing requirements** (design.md): one leader across projects, an owner per project with owner-to-owner asks, one rule set by default, and suggestions (open). A package may leave a requirement unbuilt, but must not make it harder to build.
- **Hierarchy design.** Read `designs/agent-hierarchy/README.md` in joshrotenberg/context. Note in the pull request where this package matches it, diverges from it, or could prove a piece of it. File findings back as small issues or PRs in the context repository.

## Brief S1: Owners, Tasks, minimal Policy, session rotation

**Goal.** fio has owners and tasks as facilities, so it can give its own repository an owner and steward itself (M2). Owners are long-running and must rotate. Tasks follow the provider rules from the start.

**Build**, as one slice per pull request, in this order:

1. **Owners facility.** Record and tools exactly as in design.md (Owners): `owners_create`, `owners_get`, `owners_list`, `owners_update`, `owners_pause`, `owners_resume`, `owners_retire`, `owners_ask`. An owner is a named gen_agent_server agent with kind `owner` and labels. It starts on first `owners_ask` and resumes after a restart. Kinds are `repo | project | topic`. Nothing assumes one owner per repository, or one repository per owner. Settle the open principal question (a scoped principal per owner) in design.md first, or record it as deferred with the reason. If deferred, all owners share one scoped token and fio cannot tell them apart when they call its tools, so in S1 a caller's identity comes from the leader's call (see owner-to-owner asks below), never from the token.
2. **Tasks facility.** Record and tools as in design.md (Tasks), on top of gen_agent_server's `task_start` and `task_message`, with a `:task_store` added to the runtime config in `lib/fio/agents/runtime.ex` (without one the task API returns `:tasks_disabled`), which keep one named agent per task so a task can stop on `needs_input` and resume when answered. Do not build tasks on `agents_run`: its agent is gone when the job settles. `started_by` and `owner` come from the caller. `provider` is recorded, and the facility never branches on it (only Policy's provider rule reads it). gen_agent_server tells a task's worker to report with `task_update`: make sure the worker can reach a tool by that name that writes to the same task (gen_agent_server's own, or an alias of `tasks_update`). An upstream issue to make the name configurable is welcome but does not replace a working report. A review task names the task it reviews with the tag `review_of:<task id>`. Attention comes later (stage two, item 3): for now `tasks_list` filters on `needs_input`, and the state is kept on the record so Attention can pick it up without a migration.
3. **Minimal Policy.** A rule store with the record from design.md (Policy), node and owner scopes, the `agent_start` and `task_start` hooks, and `policy_list`, `policy_get`, `policy_set`, `policy_disable`, `policy_check` and `policy_brief`. Two built-in rules to prove it:
   - **Instructions:** the node instruction text, layered over the repository's AGENTS.md or CLAUDE.md, is written into a session's instructions at `agent_start`.
   - **Provider:** at `task_start`, ordinary tasks alternate Claude and Codex, and a review task uses the provider other than the one that did the task named in its `review_of` tag. With only one backend available, both fall back to that backend, and a review runs in a fresh session.
   **Owner-to-owner asks** (design.md, One leader across projects) go through the leader in S1: owner A raises the ask with the leader, and the leader calls `owners_ask` on owner B with the tag `asked_by:<owner A id>`. `started_by` is whoever made the call (the leader); the tag records who asked. A direct route, allowed by a leader Policy rule at `tool_call`, waits for the full Policy.
   One rule set by default: an owner-scoped rule is a recorded override, and `policy_list` shows it.
4. **Session rotation.** `owners_rotate` (and `agents_rotate` for named agents), following design.md (Session rotation). Until Context exists, the outgoing session writes its handover note to a small store in its scope. The trigger is manual or the agent asking, and the `session_rotate` hook is wired so a Policy rule can fire it later. Rotation is recorded in Activity.
5. **fio's own owner.** Create the first real owner, kind `repo`, subject joshrotenberg/fio, using the tools above, and write down how it was created.

**Read first.** design.md (Owners, Tasks, Policy, Session rotation, One leader across projects). gen_agent_server's guides on tasks and personas, and `GenAgentServer.RunnerView`. custode's owner and session-continuity design notes (`design/011-provider-session-continuity.md`). Your own notes in `docs/fio2/owners/agents.md`.

**Do not.** Build Context (stage two, item 2). Build the full Policy (hooks beyond `agent_start`, `task_start` and `session_rotate`, act/ask/off at `tool_call`, Schedule). Build screens. Build cross-node delegation. Change gen_agent_server from inside fio: anything missing goes to its repository as an issue.

**Done when.** From an ordinary session using fio's tools:

- `owners_ask` on fio's own owner runs a small change as a task.
- An owner-to-owner ask works: a second owner of kind `repo` (genagent/gen_agent_server) asks for a change in fio, the leader relays it with `owners_ask` (Activity shows the leader's call, tagged `asked_by` with the second owner), and fio's owner runs the change as a task that carries the same `asked_by` tag.
- Two ordinary tasks in a row land on different providers when both are available, and `policy_check` explains each choice.
- The review task (tagged `review_of`) runs on the other provider, or on the same provider in a fresh session if only one is available, and `policy_check` explains why.
- `owners_rotate` hands over with a note, and the next `owners_ask` continues from it.
- After a restart, the owner resumes.
- A task's worker sets `needs_input` itself, `tasks_list` shows it, and `tasks_message` resumes the same agent, also when fio restarted in between.

**Gaps the owner settles in the slice, not in this brief.** Each is known; the slice that meets it either closes it (a gen_agent_server change through the C owner, or a design.md change) or records it as deferred with the reason in its pull request:

- **Labels on task jobs.** design.md wants `fio.kind` and `fio.parent` on every job, but v0.7.1 `task_start` takes no labels and submits the first job at once. Close this upstream before the Tasks slice merges.
- **Reporting tool name.** The worker must reach `task_update` (see Tasks). An issue alone does not pass the done-when check.
- **Worker scope.** Upstream `task_update` lets any runner-reachable worker report on any reachable task. It also rejects named scoped principals with `scope_unsupported`. Limit a worker to its own task, and let a scoped worker report on it, upstream or in fio.
- **Caller identity.** Under one shared token, fio cannot tell owners apart when they call its tools. Until the principal question is settled (Owners slice), a task's `owner` field and the `asked_by` tag carry who asked; `started_by` for a task an owner starts from its own session may only say `scoped`, and the pull request says so.

**Report back.** Each gap in gen_agent_server, as an issue there. Each place this brief or the design was wrong. Each finding against the context repository's hierarchy design.

## Brief S2: Context

**Goal.** Owners and tasks share what they know instead of being re-told (stage two, item 2). A session is disposable; what it learned is not. With S1 this completes M2.

**Storage** (Josh, 2026-12-20: split, live in fio and durable in the context repository):

- fio's database holds every entry. That is the live store, written often and fast: notes, findings, handover notes, task-scope entries.
- Durable entries (`decision`, `plan`, `fact` at node or owner scope) are also written as Markdown files to a configured context repository, in the format of joshrotenberg/context `standards/context-repo` (front matter `title`, `status`, `updated`, `scope`). A decision starts as `proposed`; only Josh adopts. fio commits to a local clone and pushes; it never edits a binding-tier file.
- The context repository is optional. Without one configured, Context works from the database alone, and `context_*` results say which entries are mirrored.
- Shared files are the interface: fio and taccuino read the same Markdown, and neither depends on the other.

**Build**, one slice per pull request, in order:

1. **Context facility.** Record and tools exactly as in design.md (Context): `context_put`, `context_get`, `context_list`, `context_search`, `context_brief`, `context_changes`. Scopes node, owner and task, with the access rules in design.md (Agents): an owner reads and writes its own scope and reads node scope; a task reads what it was given and writes task scope; node scope is written by admin callers only. `context_changes` delivers every change once, in order, after a snapshot, and answers `resync_required` for a cursor older than retention. Search is plain text over the database to start.
   - **Caller identity.** Owners share one scoped token and workers one runner token, so the token cannot say who is calling. fio gives each owner session and each task a per-session context key; an owner- or task-scope call must present it, and the key fixes the scope and id. Without a key a scoped or runner call is refused. The key travels with the session's MCP connection as a request header (a per-agent 0600 `mcp_config` for Claude, a secret env var named by `env_http_headers` for Codex), never in a prompt, so the model never sees it and it is not in prompts, jobs, reports or Activity (leader, 2026-12-20: gen_agent_server stores fio's prompts with the job and could not redact a key there). Only a hash is stored, and rotation issues the owner a new key. A task holds only its own key, and a task prompt that carries an owner key is refused at `tasks_start`. When owners get their own principals, the key can go.
   - **Both providers.** Codex sessions get the Context tools their role needs added to the allow list from PR 237 (`context_put`, `context_get`, `context_brief` for workers, plus `context_list` and `context_search` for owners), through `enabled_tools` so user config cannot widen it. Codex owners have no allow list yet (fio issue 238): fold 238 into this slice.
2. **Briefs.** `context_brief(scope, id)` is computed, never stored: node entries, then the owner's, then the task's, newest first within a size cap, with the cut announced. A task started by an owner gets the owner's brief at `agent_start` next to the Policy brief, without the owner restating it.
3. **Rotation on Context.** The handover note's text is written to Context (kind `note`, owner scope) and the `handovers` row keeps the delivery state (epoch, `applied_at`, carrier job, `delivered_at`) with the entry id, so an in-flight note is never lost. Agent-scope handovers (named agents without an owner) stay in `handovers` until Context has an agent scope. Migrate existing owner rows. Handover notes go only to the owner's next session, never into task briefs. The fresh session gets the Policy brief, the owner's Context brief and the note (design.md Session rotation step 3). `owners_get` keeps showing the latest note.
4. **Mirror to the context repository.** Configuration names the clone path, the remote and which scopes mirror. By default only node scope and owners of kind `project` or `topic` mirror. A decision about one repository belongs in that repository (the context repository's own rule), so repo owners don't mirror until ADRs in the repository are designed. The configuration is per instance, so work and personal material never cross (the context repository's Privacy rule).
   - Each mirrored entry has a mirror state (`pending`, `committed`, `pushed`, `conflict`) kept in the database, so an entry saved but never pushed is retried after a restart, and `context_get` shows the state.
   - Files get the right front matter and section index row, a conventional commit message and no AI attribution. fio pulls with rebase before each push on a short timer. A push failure retries and shows in Activity; it never blocks `context_put`.
   - The repository wins. A rebase conflict on a mirrored file keeps the repository's version, marks the entry `conflict` and reports it in Activity. For every mirrored kind, while the file is still `proposed` (or `note`), a repository edit replaces the entry's text on the next pull, and fio's later edits apply on top (leader, 2026-12-20). Decision files follow the repository's decisions format: Context (scope, owner, source entry), Decision (the entry's text) and Consequences. fio never writes to a file whose status is no longer `proposed` (for example after Josh adopted it), and drops a queued edit to such a file with a note in Activity.

**Read first.** design.md (Context, Session rotation, Agents access table, Conventions). joshrotenberg/context: `standards/context-repo/README.md`, `designs/context-tool/plan.md` (fio handoff and decision 8), `designs/agent-hierarchy/README.md`. Your notes in `docs/fio2/owners/agents.md` and `docs/fio2/owners/fio.md`.

**Do not.** Build Suggestions or Attention (item 3). Depend on taccuino or call it. Write `standards/` or adopt a decision. Build cross-node context. Add an embedding index.

**Done when.** From an ordinary session using fio's tools:

- An owner records a decision with `context_put`; a task it starts receives it in its brief without being told, and the task's finding lands in task scope. One of the tasks runs on Codex.
- A scoped or runner call without its context key, or with another session's key, is refused.
- `owners_rotate` writes its note to Context, and the next ask continues from it; old `handovers` rows were migrated.
- With a context repository configured, a node- or topic-scope decision appears there as a `proposed` file with valid front matter and index row; an edit made in the repository shows in `context_get` after the next pull. Without one, the same steps pass from the database alone.
- After a restart, briefs are the same and `context_changes` delivers every change once, in order; an unpushed mirror entry is pushed.

**Report back.** Gaps in gen_agent_server, as issues there. Places where this brief or design.md was wrong. Findings against the context repository's layout standard or the hierarchy design, as small issues or PRs there.

## Brief S3: Activity in full, and Attention

**Goal.** You can see what is happening and what needs you (stage two, item 3). Every facility reports what it does, and anything waiting on Josh is in one list. Screens come in item 4; this brief builds the records and tools they read.

**Build**, one slice per pull request, in order:

1. **Activity in full.** `activity_tail` exists. Add `activity_changes` (snapshot, then every event once, in order, after a cursor; `resync_required` for a cursor older than retention, the same contract as `context_changes`) and `activity_now` (what is running this moment: jobs, tasks, owners mid-ask, mirror pushes, from live state rather than the log). Check that every facility writes its events (Owners, Tasks, Policy, Context, the mirror, rotation, System) and fill the gaps. Events never carry secrets or keys; add a test that scans event text for key prefixes and for URLs with credentials. Reading Activity writes no events of its own (no `tool_call` event for `activity_*` reads), so a reader's cursor can reach the end. Retention is configured, with a default.
2. **Attention records and tools.** Ask and Gate exactly as in design.md (Attention), with `attention_list`, `attention_ask`, `attention_answer`, `attention_dismiss`, `attention_approve`, `attention_reject`. Access per tool:

   | Tool | Who may call |
   |---|---|
   | `attention_list` | admin; an owner sees only its own items. `attention_list(state: settled)` returns settled items, so an owner can read its outcomes |
   | `attention_ask` | admin and owners. `from` comes from the caller's context key (or admin), never from arguments |
   | `attention_answer`, `attention_dismiss`, `attention_approve`, `attention_reject` | admin only. The leader answering on Josh's word is Policy, not something the server checks |

   An owner sees the outcome of its own items, also after it rotates. An ask may have no options (a free-text answer). Every raise and answer is in Activity. Leave room for a third kind (Suggestions, still an open design item): `kind` is open, and the list ordering is defined per kind. Codex owners get `attention_ask` and `attention_list` on their allow list.
3. **Tasks and owners feed Attention.** A task in `needs_input` shows as an ask without any other step (design.md Tasks), bound to that specific question; answering it calls `tasks_message` with the expected question, so a stale answer cannot reach a newer question. The item closes when the question is answered by any allowed route, when the task closes or stops, and stays open with the error if the send fails. A task's question may be answered by admin or by the task's own owner (with its owner key); `tasks_message` enforces that, so no other owner can answer it. A Codex commit that failed, a mirror conflict and a refused push show as items too. Automatic items are deduplicated by source and subject (one failure, one item), and close when the condition clears. Mirror errors are redacted (no credentials in URLs). The derived signal per owner (design.md Attention, from custode's design 007) is computed, never stored, and returned by `owners_get` and `owners_list`.
4. **Screens switch from fakes.** Everything at `/` and Needs you at `/needs-you` read the real Activity and Attention through `FioWeb.Sources`. No new screen work beyond the switch; item 4 does the rest. The screens have no sign-in yet (the known M3 gap). The boundary is the node's loopback bind with Host and Origin checks and LiveView's CSRF session; settling an item from the screen goes through the same admin path as the tools and is recorded as `decided_by: screen`. When the node binds anything other than loopback (`FIO_BIND`), the screens are read-only and refuse to settle items until M3 sign-in lands. Device-token sign-in stays an M3 blocker before the node is reachable off the laptop. The switch may add a free-text answer field to `/needs-you` for asks without options.

**Read first.** design.md (Activity, Attention and its Suggestions item, Tasks, Screens, Conventions). custode's design 007 for the signal. `FioWeb.Sources` and package E's notes. The context repository's hierarchy design (H9, suggestions without noise).

**Do not.** Build Suggestions, routing to owners (fio issue 229) or the digest. Build Schedule or Policy actions at `tool_call`. Add screens beyond switching the two to real sources. Let an owner answer an ask or gate it raised itself.

**Done when.** From an ordinary session using fio's tools, on the live node:

- `activity_changes` from a fresh cursor shows an owner ask, the task it starts, a Context write and a rotation, each once and in order, and `activity_now` shows the running task while it runs.
- A task that sets `needs_input` appears in `attention_list` with its question and options; `attention_answer` resumes it.
- An owner raises a gate; `attention_approve` and `attention_reject` each settle one, and the owner sees the outcome. A scoped or runner caller cannot answer an item, and another owner cannot answer a task's question through `tasks_message`, while the task's own owner can.
- A request with a non-loopback Host or a foreign Origin cannot load `/needs-you` or settle an item.
- `owners_list` shows a signal per owner that changes from working to needs answer and back.
- `/needs-you` lists the real items and `/` shows their count.
- After a restart, open items and cursors carry on.

**Known gap.** The stale-answer check reads the task and then sends, so a question that changes in between can still receive the answer. Closing it needs `task_message` with `expected_question` in gen_agent_server (issue 238, C owner); fio adopts it once that lands.

**Report back.** Gaps in gen_agent_server, as issues there. Places where this brief or design.md was wrong. Findings against the hierarchy design, as small issues or PRs in the context repository.
