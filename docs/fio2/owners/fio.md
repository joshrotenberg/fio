# fio's own owner

fio's first real owner: kind `repo`, subject `joshrotenberg/fio`. It was created on 2026-12-20 on the live node, the release started with `scripts/fio` from `<home>/Code/github.com/joshrotenberg/fio`, listening on `http://localhost:4747/mcp`, with data in `<home>/.fio`. Below, `<home>` is the node user's home directory and `<node>` is the node's name.

## How it was created

The owner's checkout is a separate detached worktree of `origin/main`, so the owner and its tasks never touch the checkout the node is built from:

```bash
git -C <home>/Code/github.com/joshrotenberg/fio worktree add --detach ../fio-owner origin/main
```

The owner was created with one admin call:

```json
{"name": "owners_create", "arguments": {
  "name": "fio",
  "kind": "repo",
  "subject": "joshrotenberg/fio",
  "persona": "claude-builder",
  "checkouts": ["<home>/Code/github.com/joshrotenberg/fio-owner"]
}}
```

Result: `id` `<node>/owner/fio`, agent `owner-fio`, state `active`, epoch 1.

The brief the owner gets has two layers:

```json
{"name": "policy_check", "arguments": {"hook": "agent_start", "owner": "fio"}}
```

returns `layers`: `repository`, from `<home>/Code/github.com/joshrotenberg/fio-owner/AGENTS.md`, and `node`, from `<node>/rule/instructions`.

Each task fio's owner starts runs in its own worktree of that checkout, under `<home>/.fio/tasks/worktrees/fio/` (PR 234). To move the owner to a newer main, update the checkout: `git -C ../fio-owner fetch && git -C ../fio-owner checkout --detach origin/main`.

A second owner was created for the owner-to-owner check: `gas`, kind `repo`, subject `genagent/gen_agent_server`, persona `claude-builder`, with no checkouts.

## Stage two S1 done-check, 2026-12-20

All calls went through fio's MCP tools against the live node. The original run was at `c3dce3f`; the step 4 re-run was at `fb239e9`; the step 3 re-run with build tasks was on a node built from the PR 245 branch (merged as `886acff`). Josh decided that fio commits for Codex builders, so builds alternate between providers like other ordinary tasks.

| Step | Result | Evidence |
|---|---|---|
| 1. `owners_ask` on fio's owner runs a small change as a task | Pass | The ask told the owner to call `tasks_start` with `owner: "fio"`, `persona: "claude-builder"`. The owner did so and started `task_b2c8e1e131e3`, which `tasks_get` shows as `owner: fio`, `persona: claude-builder`, `started_by: scoped`. The worker committed `e67a1eb` on `docs/done-check-step1` in `<home>/.fio/tasks/worktrees/fio/1e458b9bd55b6167` and reported `ready_for_review`. The owner's checkout was untouched. |
| 2. Owner-to-owner ask with `asked_by` | Pass | The gas owner wrote the request. The leader relayed it with `owners_ask` and tags `["asked_by:<node>/owner/gas"]`. Activity shows `admin asked owner fio: job job_d7c1f3a224dc (asked_by:<node>/owner/gas)`. fio's owner started `task_23a95b505945` with the same tag, and it committed `504104d` on `docs/done-check-step2`. |
| 3. Two ordinary tasks alternate providers | Pass | Two text-only tasks were started back to back with `tasks_start`, `owner: "fio"` and no persona: `task_65de93568952` ran on codex-builder, and `task_3eca086351f1` ran on claude-builder. `policy_check` (task_start, task_id) gives, for the first, "rule <node>/rule/provider: alternate; the last ordinary task ran on claude, so this one runs on codex", and for the second, "... the last ordinary task ran on codex, so this one runs on claude". The Codex task could not call `tasks_update` (the gap in step 4, fixed in PR 237). A Codex builder under `workspace_write` cannot commit, because Codex keeps every `.git` read-only (checked with real `codex exec` runs in a linked worktree, with the git dir added as a writable root, and in a plain clone), so Josh decided fio commits for it. Re-run with build tasks after Josh decided fio commits for Codex builders (PR 245): `task_da094b5093fb` went to codex-builder ("the last ordinary task ran on claude, so this one runs on codex"). Its worker only edited, and fio committed `da21823`, "docs: done-check step 3 build 1", on `docs/task_da094b5093fb`, with Activity `task_committed`. `task_7354e5db2305` went to claude-builder ("the last ordinary task ran on codex, so this one runs on claude") and committed `e2ce3cd` itself. |
| 4. Review task (`review_of`) on the other provider | Pass | `task_4f85decd68a5`, tagged `review_of:task_b2c8e1e131e3`, ran on codex-reviewer. `policy_check` (task_start, task_id) gives: "rule <node>/rule/provider: other_than_reviewed; task task_b2c8e1e131e3 ran on claude, so its review runs on codex". The reviewer approved. On the first run, Codex could not call `tasks_update`, because its MCP tool calls need approval under `approval_policy: never`, and the task settled from the job's final reply. Re-run after PR 237 on a node at `fb239e9`: `task_e27c1f37d535`, same tag, ran on codex-reviewer. Activity shows `tasks_update by runner: ok` and `task task_e27c1f37d535 reported ready_for_review`, with the report "review: approve". |
| 5. `owners_rotate` hands over with a note, and the next ask continues from it | Pass | The rotate with a note moved the epoch to 2. The next `owners_ask` (epoch 2) answered from the note: "The marker word is HAZELNUT, and steps 1, 2 and 4 passed." |
| 6. After a restart, the owner resumes | Pass | After the node was stopped and started again, `owners_get` showed `active`, epoch 2. The next ask answered from the same conversation: "In my previous answer I told you the marker word was HAZELNUT." |
| 7. Worker sets `needs_input`, `tasks_list` shows it, `tasks_message` resumes the same agent across a restart | Pass | The worker of `task_08e8933bb2dc` set `needs_input` itself ("Which colour: red or blue?", options red and blue), and `tasks_list` showed it. The node was restarted while the task was waiting. `tasks_message` with text "blue" resumed agent `task-08e8933bb2dc` (job `job_f482160f4418`), and the worker reported "answer received: blue". |

The task branches stay local in their worktrees and were not pushed. `task_eb74447dda57`, from the first run before task worktrees existed, was closed as `dropped`.

## Stage two S2 done-check, 2026-12-20

All calls went through fio's MCP tools against the live node, restarted at `c97cc32` (the merge of PR 252), which ran the S2 migrations. The mirror was pointed at a scratch context repository: a local bare copy of joshrotenberg/context at `<home>/.fio-context-scratch/remote.git`, with fio's clone at `<home>/.fio-context-scratch/clone` (`FIO_CONTEXT_REPO`) and a second clone standing in for Josh. The real context repository was not touched. A topic owner `s2check` (claude-builder) was created for the check.

| Step | Result | Evidence |
|---|---|---|
| 1. An owner records a decision; a task it starts gets it in its brief without being told; the task's finding lands in task scope; one task runs on Codex | Pass | `s2check` called `context_put` (decision `ctx_3f9bbe1885eb`, owner scope) and `tasks_start` with persona codex-builder and a prompt that did not mention the decision. `task_f3b32a2e5d4c` ran on codex, wrote finding `ctx_3f825379563d` in task scope with author `task/task_f3b32a2e5d4c` and text "brief said: S2 check: the job queue stays on SQLite", and reported `ready_for_review`. |
| 2. A scoped or runner call without its key, or with another session's key, is refused | Pass | `forbidden` for: scoped token without a key ("a context key is required"); runner token without a key; scoped token presenting the task's key; runner token with the task's key writing owner scope; runner token with a made-up key. The runner token with the task's own key reads its scopes. |
| 3. `owners_rotate` writes its note to Context, the next ask continues from it, old rows migrated | Pass | The rotate wrote the note as `ctx_27e24a69e032` (kind `note`, owner scope, `handover: true`, not mirrored); epoch 2. The next ask answered "Marker word: JUNIPER, from the previous session's handover note", and named the owner decision from its brief. `delivered_at` is set when the next owner ask prepares its prompt, not when the carrier job completes. fio's S1 handover row was migrated to `ctx_h0000001` and `owners_get` shows it. |
| 4. A node- or topic-scope decision appears in the repository as `proposed` with front matter and index row; a repository edit shows in `context_get` after the next pull | Pass with a repository; the no-repository path is covered by tests only | `decisions/2026-12-20-s2-check-the-job-queue-stays-on-sqlite.md` was pushed with `title`, `status: proposed`, `updated`, `scope: project:s2check`, Context, Decision and Consequences sections, an index row in `decisions/README.md`, commit "docs(decisions): propose s2 check: the job queue stays on sqlite" under the clone's identity, no AI attribution. A Decision edit committed in the second clone came back within a minute as revision 2, author `repository`, state `pushed`. The no-repository path was not re-run live; the test suite and the slice scratch runs cover it, and steps 1 to 3 do not depend on the mirror. |
| 5. After a restart, briefs are the same, `context_changes` delivers every change once and in order, an unpushed entry is pushed | Pass | With the remote moved away, node decision `ctx_d03f6afc487e` stayed `committed` with a fetch error. The node was restarted and the remote restored: the entry was pushed ("docs(decisions): propose s2 check: committed while the remote was away"). Across a second restart, `context_brief(owner, s2check)` and `context_changes` from cursor 0 (seqs 1 to 6) were byte-identical, and cursor 6 returned no changes. |

## Open

- Pointing the live node at joshrotenberg/context waits for Josh's go. Until then the live node mirrors to the scratch repository.
- Context follow-ups are in issues 249, 250, 253 and 255.
- Task worktree cleanup and the other leftovers are in issues 231, 232, 233 and 235.
