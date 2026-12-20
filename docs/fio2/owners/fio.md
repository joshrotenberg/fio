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
| 3. Two ordinary tasks alternate providers | Pass | Two text-only tasks were started back to back with `tasks_start`, `owner: "fio"` and no persona: `task_65de93568952` ran on codex-builder, and `task_3eca086351f1` ran on claude-builder. `policy_check` (task_start, task_id) gives, for the first, "rule <node>/rule/provider: alternate; the last ordinary task ran on claude, so this one runs on codex", and for the second, "... the last ordinary task ran on codex, so this one runs on claude". The Codex task could not call `tasks_update` (the gap in step 4, fixed in PR 237). Build tasks are a separate question for Josh: a Codex builder under `workspace_write` cannot commit, because Codex keeps every `.git` read-only (checked with real `codex exec` runs in a linked worktree, with the git dir added as a writable root, and in a plain clone). Re-run with build tasks after Josh decided fio commits for Codex builders (PR 245): `task_da094b5093fb` went to codex-builder ("the last ordinary task ran on claude, so this one runs on codex"). Its worker only edited, and fio committed `da21823`, "docs: done-check step 3 build 1", on `docs/task_da094b5093fb`, with Activity `task_committed`. `task_7354e5db2305` went to claude-builder ("the last ordinary task ran on codex, so this one runs on claude") and committed `e2ce3cd` itself. |
| 4. Review task (`review_of`) on the other provider | Pass | `task_4f85decd68a5`, tagged `review_of:task_b2c8e1e131e3`, ran on codex-reviewer. `policy_check` (task_start, task_id) gives: "rule <node>/rule/provider: other_than_reviewed; task task_b2c8e1e131e3 ran on claude, so its review runs on codex". The reviewer approved. On the first run, Codex could not call `tasks_update`, because its MCP tool calls need approval under `approval_policy: never`, and the task settled from the job's final reply. Re-run after PR 237 on a node at `fb239e9`: `task_e27c1f37d535`, same tag, ran on codex-reviewer. Activity shows `tasks_update by runner: ok` and `task task_e27c1f37d535 reported ready_for_review`, with the report "review: approve". |
| 5. `owners_rotate` hands over with a note, and the next ask continues from it | Pass | The rotate with a note moved the epoch to 2. The next `owners_ask` (epoch 2) answered from the note: "The marker word is HAZELNUT, and steps 1, 2 and 4 passed." |
| 6. After a restart, the owner resumes | Pass | After the node was stopped and started again, `owners_get` showed `active`, epoch 2. The next ask answered from the same conversation: "In my previous answer I told you the marker word was HAZELNUT." |
| 7. Worker sets `needs_input`, `tasks_list` shows it, `tasks_message` resumes the same agent across a restart | Pass | The worker of `task_08e8933bb2dc` set `needs_input` itself ("Which colour: red or blue?", options red and blue), and `tasks_list` showed it. The node was restarted while the task was waiting. `tasks_message` with text "blue" resumed agent `task-08e8933bb2dc` (job `job_f482160f4418`), and the worker reported "answer received: blue". |

The task branches stay local in their worktrees and were not pushed. `task_eb74447dda57`, from the first run before task worktrees existed, was closed as `dropped`.

## Open

- A Codex owner's fio tool list is in S2 slice 1 (issue 238). Codex task workers are limited to `tasks_update` and `task_update` (PR 237).
- Task worktree cleanup and the other leftovers are in issues 231, 232, 233 and 235.
