# fio's own owner

fio's first real owner: kind `repo`, subject `joshrotenberg/fio`. It was created on 2026-12-20 on the live node, the release started with `scripts/fio` from `~/Code/github.com/joshrotenberg/fio`, listening on `http://localhost:4747/mcp`, with data in `~/.fio`.

## How it was created

The owner's checkout is a separate detached worktree of `origin/main`, so the owner and its tasks never touch the checkout the node is built from:

```bash
git -C ~/Code/github.com/joshrotenberg/fio worktree add --detach ../fio-owner origin/main
```

The owner was created with one admin call:

```json
{"name": "owners_create", "arguments": {
  "name": "fio",
  "kind": "repo",
  "subject": "joshrotenberg/fio",
  "persona": "claude-builder",
  "checkouts": ["/Users/joshrotenberg/Code/github.com/joshrotenberg/fio-owner"]
}}
```

Result: `id` `joshs-macbook-pro/owner/fio`, agent `owner-fio`, state `active`, epoch 1. `policy_check` with hook `agent_start` (and `policy_brief`) shows two layers: the checkout's `AGENTS.md` and the node rule `instructions`.

Each task fio's owner starts runs in its own worktree of that checkout, under `~/.fio/tasks/worktrees/fio/` (PR 234). To move the owner to a newer main, update the checkout: `git -C ../fio-owner fetch && git -C ../fio-owner checkout --detach origin/main`.

A second owner was created for the owner-to-owner check: `gas`, kind `repo`, subject `genagent/gen_agent_server`, persona `claude-builder`, with no checkouts.

## Stage two S1 done-check, 2026-12-20

All calls went through fio's MCP tools against the live node at `c3dce3f`. Under the leader's interim choice, builds run on Claude and Codex runs reviews. Josh is deciding the Codex question (step 3).

| Step | Result | Evidence |
|---|---|---|
| 1. `owners_ask` on fio's owner runs a small change as a task | Pass | The ask started `task_b2c8e1e131e3` (claude-builder, `started_by: scoped`). The worker committed `e67a1eb` on `docs/done-check-step1` in `~/.fio/tasks/worktrees/fio/1e458b9bd55b6167` and reported `ready_for_review`. The owner's checkout was untouched. |
| 2. Owner-to-owner ask with `asked_by` | Pass | The gas owner wrote the request. The leader relayed it with `owners_ask` and tags `["asked_by:joshs-macbook-pro/owner/gas"]`. Activity shows `admin asked owner fio: job job_d7c1f3a224dc (asked_by:joshs-macbook-pro/owner/gas)`. fio's owner started `task_23a95b505945` with the same tag, and it committed `504104d` on `docs/done-check-step2`. |
| 3. Two ordinary tasks alternate providers | On hold | A Codex builder under `workspace_write` cannot commit, because Codex keeps every `.git` read-only (checked with real `codex exec` runs in a linked worktree, with the git dir added as a writable root, and in a plain clone). Alternation would put every second build on a provider that cannot commit. Josh is deciding. |
| 4. Review task (`review_of`) on the other provider | Pass, with a gap | `task_4f85decd68a5`, tagged `review_of:task_b2c8e1e131e3`, ran on codex-reviewer. `policy_check` (task_start, task_id) gives: "rule joshs-macbook-pro/rule/provider: other_than_reviewed; task task_b2c8e1e131e3 ran on claude, so its review runs on codex". The reviewer approved. Gap: Codex could not call `tasks_update`, because its MCP tool calls need approval under `approval_policy: never`. The task still settled from the job's final reply. |
| 5. `owners_rotate` hands over with a note, and the next ask continues from it | Pass | The rotate with a note moved the epoch to 2. The next `owners_ask` (epoch 2) answered from the note: "The marker word is HAZELNUT, and steps 1, 2 and 4 passed." |
| 6. After a restart, the owner resumes | Pass | After the node was stopped and started again, `owners_get` showed `active`, epoch 2. The next ask answered from the same conversation: "In my previous answer I told you the marker word was HAZELNUT." |
| 7. Worker sets `needs_input`, `tasks_list` shows it, `tasks_message` resumes the same agent across a restart | Pass | The worker of `task_08e8933bb2dc` set `needs_input` itself ("Which colour: red or blue?", options red and blue), and `tasks_list` showed it. The node was restarted while the task was waiting. `tasks_message` with text "blue" resumed agent `task-08e8933bb2dc` (job `job_f482160f4418`), and the worker reported "answer received: blue". |

The task branches stay local in their worktrees and were not pushed. `task_eb74447dda57`, from the first run before task worktrees existed, was closed as `dropped`.

## Open

- Step 3 waits on Josh's decision about Codex builders.
- Codex tasks cannot call fio's tools under `approval_policy: never` (step 4).
- Task worktree cleanup and the other leftovers are in issues 231, 232, 233 and 235.
