# Worker protocol

A worker is any process that can reach the capo's URL with the app token and speak three
HTTP calls. The worker in `src/worker` is one implementation; a CI runner, a Sprite service,
a script in another language, or a person with curl could be another. The capo never calls a
worker; workers pull.

## Claim

`POST /api/workers/{worker id}/claim` with the worker's declaration:

```json
{
  "place": "local",
  "kinds": ["shell", "check", "claude-code", "codex", "subagent", "provision", "deploy"],
  "credentials": ["gh", "claude", "codex"],
  "repos": ["joshrotenberg/fio", "joshrotenberg/parole"],
  "tools": ["node", "rust", "mise"],
  "max_jobs": 2,
  "running": 0,
  "cpus": 8,
  "free_mb": 4096,
  "wait_ms": 25000
}
```

- The capo records the declaration (this is the worker heartbeat), picks the oldest queued
  job whose `kind` the worker lists and whose `needs` the declaration satisfies, marks it running for
  this worker, and returns `{"job": ...}`. With nothing to give it holds the request open up
  to `wait_ms` and returns `{"job": null}`.
- `place` is `local` or `sprite`. A `sprite` worker leaves a job a live `local` worker with
  a free slot (`running < max_jobs`) could run until the job has waited past the capo's
  patience window. That local worker must list the job's kind and satisfy its needs; jobs
  with `needs.isolation` go only to `sprite` workers.
- `credentials`, `repos` and `tools` are matched by name against the job's `needs`. A worker
  listing `mise` in `tools` is treated as able to install any tool.
- A worker at capacity still claims with `wait_ms: 0` so its row stays fresh; a worker not
  heard from for 90 seconds is not live. Claims refresh worker liveness, not the heartbeats
  of its running jobs.

## Events

`POST /api/jobs/{job id}/events` with `{"events": [...]}`, at most 500 events per batch,
each event one of:

```json
{ "type": "status",   "text": "claude in /path (--model opus --effort high)", "data": {} }
{ "type": "progress", "text": "Read src/server/app.ts", "data": { "tool": "Read" } }
{ "type": "text",     "text": "a paragraph the agent said", "data": {} }
{ "type": "usage",    "text": "", "data": { "provider": "codex", "model": "default", "input_tokens": 1, "output_tokens": 1 } }
```

Claiming a job sets its initial heartbeat. Each events post refreshes that job's heartbeat;
an empty batch is enough for a quiet job. Post events for each running job before 120 seconds
pass without one (the default timeout), or it can be requeued even while the worker keeps
claiming. The reference worker sends a heartbeat every 30 seconds. Requeueing happens lazily
when any worker claims, so another worker can then claim and run the job. Events show in the
Jobs panel and are kept.

## Finish

`POST /api/jobs/{job id}/finish` with either `{"error": "what went wrong"}` or
`{"result": report}`. The `error` string must be non-empty. Finish returns 409 if the job
is no longer `running`, including when it has been cancelled or requeued. The report is the
same shape for every kind:

```json
{
  "done": "what changed, with links",
  "next": "what should happen next",
  "blockers": "",
  "decisions": "choices made and why",
  "snippet": "one line worth showing",
  "attention": [
    {
      "id": "846f8e9d-1",
      "kind": "approval",
      "text": "merge?",
      "options": ["yes", "no"],
      "recommended": "yes",
      "answer": null
    }
  ],
  "artifacts": { "commits": [], "prs": [], "files": [] }
}
```

Each `attention` item requires an `id`, which should be unique within the job because
`POST /api/jobs/{job id}/answer` matches items by it. `attention` kinds are `question`,
`approval`, `choice` and `discuss`. `recommended` is optional: one of the options, which the
dashboard shows as the primary button, first in the row. Two conventions ride on `done`: a review job puts
`VERDICT: approve` or `VERDICT: changes` on its first line, and a
check job puts `CHECKS: pass` or `CHECKS: fail`; the capo records both against the PR head.

A report carries `document` (empty when there is no write-up; always present in the schema a model fills, as strict structured output requires), a string of Markdown: a research job's write-up, which
the capo adds as the next revision of the research document named by `input.research`. It is
optional; reports without it are unchanged. A research job's `input` carries `research` (the
document name), `mode` (`write-up`, `read`, or `prototype`), `prompt`, an optional
`follow_up`, `budget` (`minutes`, `tokens`), and `profile`. The reference worker fills
`document` as follows:
- `subagent`: when `input.research` is set, the model's structured output requires
  `document`.
- `claude-code` and `codex`: the agent writes `RESEARCH.md` at the root of the job's worktree,
  and the worker reads it into `document` before finishing when the report's `document` is
  absent or blank. A `RESEARCH.md` that was already in the worktree and is unchanged when the
  job ends is not read.
- Any kind: when `input.budget.minutes` is set, the worker cancels the job after that many
  minutes and finishes it with the error `stopped at its budget of N minutes`. A job whose
  budget ran out during checkout is not started, and a report that arrives after the budget ran
  out is not accepted.

## Restart

A worker that updates itself records it with `POST /api/workers/{worker id}/restart`:
`{ "project": "joshrotenberg/fio", "from": "<sha>", "to": "<sha>" }`, plus `"error"` when the
update failed. The capo stores it as a finished `restart` job (failed when `error` is set), so
the Jobs panel shows it with the rest. It answers 201 with the job.

## What the capo expects of a worker

- Run each job in its own checkout (the reference worker uses a clone per repo and a worktree
  per job) and never in the person's own.
- Keep the agent's context hermetic: only what the platform forces and what the job carries.
  The job's `input` holds the prompt; `skills/work-style.md` in this repo is what the reference
  worker prepends.
- Honor `input.profile` (`tier`, `effort`, optional `model`) when the kind has a model.
- Report honestly: a failed command is `error` or `CHECKS: fail`, never a cheerful `done`.

## Reading state

`GET /api/jobs`, `GET /api/jobs/{id}`, `GET /api/workers` and `GET /api/watch` are the same
reads the panels use; `POST /api/jobs` enqueues. All with `Authorization: Bearer <token>`.

## Worker details and restart requests

Claims may include `details`, `control_version: 1`, and `updating: true`. These fields are
optional so older workers and other protocol implementations can keep claiming unchanged.
`details` contains only observations:

```json
{
  "name": "Joshs-MacBook-Pro",
  "platform": "darwin 25.0.0 arm64",
  "commit": "abcdef1234567890",
  "started_at": 1792800000000,
  "versions": { "claude-code": "2.0.0", "codex": "codex-cli 1.0.0" },
  "checkouts": {
    "repos": ["joshrotenberg/fio"],
    "worktrees": [{ "repo": "joshrotenberg/fio", "job_id": "job-id" }],
    "disk_mb": 1024,
    "observed_at": 1792800000000
  }
}
```

Times are Unix milliseconds. Identity and CLI versions describe the process at startup.
The reference worker refreshes checkout observations at most once a minute. Disk usage covers
its work directory, including clones, worktrees, and caches. An unavailable measurement is
`null`. Credential declarations remain names only, never tokens or other credential values.
The credential names reflect the existing probes: `gh` authentication, CLI availability for
`claude`, `codex`, and `sprite`, and configured API keys. CLI availability does not verify a
subscription login. `FIO_WORKER_PLACE=sprite` selects Sprite placement; the Sprite installer
sets it. Packaged Sprite workers read their commit from the deployment's `fio.commit` file.

`GET /api/workers` retains `workers`, `live`, and `sprites`. Each worker adds `state` (`idle`,
`busy`, `updating`, `offline`), `uptime_ms`, `current_jobs` (with `elapsed_ms` and the latest
progress or status event), `history` (ten finished jobs), `recent` (done/failed counts over
24 hours), `last_failure`, `restarts` (five restart results), and `restart_requested_at`.
The timeout remains 90 seconds; offline workers retain their last observations and assignments,
but uptime is unknown. Missing details from older workers are unknown. The capo's
`list_workers` tool reads this same view. Per-worker history does not depend on the Jobs
panel's global limit.

`POST /api/workers/{id}/restart` with `{"request":true}` requests a restart and returns 202.
It requires a live worker advertising `control_version: 1` and `details.started_at`; unsupported, unknown, or offline
workers return 409. The request persists in SQLite. Repeating it is idempotent. This is distinct
from the existing `{project, from, to, error?}` body, which continues recording restart results.

A requested worker receives `{"job":null,"restart":true}` on its next claim, including an
already waiting poll. The capo stops assigning it jobs. The worker waits for its running jobs
to finish, keeps heartbeats flowing with `updating: true`, records the restart result, then
exits 75 for the existing supervisor or service manager. Its first claim with a changed
`details.started_at` acknowledges the restart and clears the request, independent of clock
skew between the worker and capo. A self-update also reports `updating: true` before applying.
