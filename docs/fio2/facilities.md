# fio 2: facilities design

Dec 18, 2026 · @Josh Rotenberg

fio 2 is one place for every workstream: a single conversation and a dashboard over the same records, with Claude and Codex working on shared context. This doc defines its facilities without choosing a backend. The first build is Elixir with Phoenix LiveView.

## What you experience

The design is judged against six promises. Every facility below exists to keep one of them.

1. **One place.** One conversation covers every workstream. There is no chat list and no “new chat”.
2. **Conversation and dashboard are two views of the same records.** Anything you can do in one, you can do in the other, and you choose which has the main focus.
3. **It speaks first.** Digests, check-ins and “needs you” asks arrive without being requested. It also answers when you ask.
4. **It says when it needs you, and only then.** Every ask is a decision with options and a recommendation. Everything else it handles and reports.
5. **Providers are interchangeable.** Claude and Codex both work by default, on your subscriptions. Others can be added. A task can move from one to the other mid-flight.
6. **Nothing is re-explained.** Every worker reads and writes the same context, history and tasks, whichever provider it runs on.

## At a glance

*Diagram: Every client and every agent reaches the core through one op contract (fio 2 architecture · 3 clients, 8 facilities, 3 agents)*

Clients above and agents below use the same three calls. The driver and the workers hold no state of their own: everything durable lives in the core’s store.

## Facilities

There are ten facilities. Each owns its records and exposes them only through ops and events, so any one can be rebuilt or moved without touching the others.

| Facility | What it does | Owns | Promise |
| --- | --- | --- | --- |
| Conversation | One main conversation (Everything) plus one thread per stream. Everything holds your messages, digests, asks and results. Each stream’s thread holds its detailed back-and-forth. The driver routes a message typed in Everything to the right stream. | Message | 1, 2 |
| Streams | Groups work by goal (banco, a study plan). Holds priority, state and pause. | Stream | 1 |
| Tasks | Durable units of work with a status, an assignee and a lease so two workers never run the same one. | Task, Run | 2, 5 |
| Decisions | Every ask to you: a question, options, a recommendation, and your answer. Blocks the tasks waiting on it. | Decision | 4 |
| Context | One shared record per stream: plan, decisions, findings, history. Versioned. Every worker reads it before it starts and writes to it when it learns something. | ContextEntry | 6 |
| Driver | The agent you talk to. Turns a message into a plan, tasks and decisions, routes tasks to providers, and writes digests and check-ins. It is itself a worker with wider grants. | (none: it only calls ops) | 1, 3 |
| Workers | Processes that claim tasks and run a provider’s CLI: Claude Code or Codex, on a cloud box or your Mac. They heartbeat and report steps. | Worker, Session | 5 |
| Scheduler | Fires triggers: a time (weekday 8 AM digest), an interval (hourly PR watch) or an event (a PR merged, a worker went offline). A trigger creates a task or wakes the driver. | Trigger | 3 |
| Attention | Decides what reaches you and how: the “needs you” list, the “since you were here” summary, and push notifications. Tracks what you’ve seen per device. | Cursor, Notification | 3, 4 |
| Connectors | Typed access to outside systems (GitHub first). Reads are free. Writes are ops with a declared effect, and policy decides whether each one acts or asks. | Policy | 4 |

Two things are deliberately not facilities. **Views** (Chat, Split, Board, phone) are pure front end over these records. **Providers** are a property of a worker, not a separate service.

## Records

Every record is a plain map with a schema, an id, and created and updated times. Records never embed each other: they refer by id. That keeps them storable in SQLite, Datalevin or Postgres alike.

| Record | Key fields | Notes |
| --- | --- | --- |
| Message | kind (user, agent, digest, check-in, op), text, stream?, actor, op?, decision?, reply-to? | A message with no stream belongs to Everything. A message with a stream belongs to that stream’s thread, and is flagged as surfaced when it also shows in Everything (an ask, a result). |
| Stream | name, goal, state (moving, needs-you, idle, paused), priority | State is derived from its tasks, except `paused`, which you set. |
| Task | stream, title, status (queued, running, review, needs-you, scheduled, done, failed), assignee (provider or you), role (build, review, research), depends-on\[\], decision?, trigger? | `review` means work is finished and waiting for a check by the other provider or by you. |
| Run | task, worker, session, started, ended, result, lease (holder, fence, until) | One attempt at a task. A task has many runs: build by Claude, review by Codex, a retry. |
| Step | run, at, kind (tool, text, diff, finding), summary, detail? | The trace of a run, appended as it happens. Powers the task trace view. |
| Decision | stream, question, context, options\[\], recommended, chosen?, chosen-at?, note?, asked-by | Options carry a label and a one-line consequence. |
| ContextEntry | stream, section (plan, decision, finding, history, note), text, by, rev, supersedes? | Append-only. An edit is a new entry that supersedes an old one, so history is never lost. |
| Worker | provider, place (cloud, mac), state (online, waiting, asleep, offline), capabilities\[\], last-heartbeat | Capabilities say what it can reach: a repo checkout, a signed-in CLI, a browser. |
| Session | worker, provider, stream?, provider-session-id, state | A provider’s own conversation, kept so a run can resume it. It lives on the worker’s disk and is disposable. |
| Trigger | kind (time, interval, event), spec, action (create task, wake driver), enabled, next-fire | Scheduled tasks in the UI are triggers plus the tasks they made. |
| Policy | scope (global, stream), effect, rule (act, ask, off) | For example: merges ask everywhere, comments act in banco. |
| Cursor | device, last-seen-message, last-seen-event | Drives “since you were here” and unread marks. |

The rule that makes cross-provider work possible: **a Session is disposable, Context is not.** A provider’s own session memory is a cache. Anything a second worker would need goes into ContextEntry or Step before a run ends.

## Op contract and live events

Everything talks to the core the same way: the web app, the phone, a worker, the driver, a CLI. There are three calls.

1. **describe** returns every op with its input schema, output schema, effects and an example. A client can render a form or generate types from it.
2. **request** sends `{op, input}` and gets back `{ok, value}` or `{ok: false, error: {type, message}}`. One op per request.
3. **events** is a stream of record changes after a cursor: `{seq, record, id, change}`. A client reconnects with its last `seq` and misses nothing.

Rules for ops:

- Reads have no effects. Writes declare them (`store/write`, `github/write`, `worker/start`). Policy checks effects, not op names.
- Every write takes an idempotency key, so a retry from a flaky phone connection can’t double-send.
- Callers have grants. You hold all of them. A worker can append steps and context for its own run, and can’t answer a decision.
- The transport is not part of the contract. HTTP + server-sent events is the first one. The same ops can sit behind MCP or a CLI.

The ops, by facility:

| Facility | Reads | Writes |
| --- | --- | --- |
| Conversation | message/list | message/send, message/react |
| Streams | stream/list, stream/get | stream/create, stream/update, stream/pause |
| Tasks | task/list, task/get, run/list, step/list | task/create, task/update, task/cancel, task/claim, task/complete, step/append |
| Decisions | decision/list, decision/get | decision/ask, decision/decide |
| Context | context/get, context/history | context/append |
| Workers | worker/list, session/list | worker/register, worker/heartbeat, session/request |
| Scheduler | trigger/list | trigger/create, trigger/update, trigger/fire |
| Attention | attention/needs-you, attention/since | attention/seen, device/subscribe |
| Connectors | policy/list | policy/set, plus one op per connector write |

The prototype already calls eight of these through one module, against sample data.

## Workers, providers and shared context

A worker is a small process that connects out to the core, so nothing needs to reach into your Mac. It runs one provider’s CLI on your subscription.

How a task runs:

1. The driver creates a task with a role and, optionally, a preferred provider.
2. A worker whose capabilities fit claims it and gets a lease. The lease has a fence number, so a worker that went to sleep can’t write stale results after another took over.
3. The worker builds the prompt from three things: the task, the stream’s context (plan, decisions, findings), and the steps of earlier runs on the same task.
4. It starts or resumes the provider’s CLI and streams steps back as they happen.
5. At the end it writes what it learned to context, then completes the run with a result.
6. If the task needs review, a second run is queued for the other provider. That worker gets the same context plus the first run’s steps and diff.

Routing rules the driver applies by default:

| Situation | Rule |
| --- | --- |
| Build then review | The reviewer is a different provider from the builder. |
| No preference given | Alternate providers per task within a stream, so both stay exercised. |
| A provider is unavailable (quota, offline Mac) | Fall back to the other and say so in the conversation. |
| A task needs something only one place has (your Mac’s checkout, a signed-in tool) | Capabilities decide, not provider. |

Adding a provider means writing one worker adapter: start a session, send a prompt, stream steps, resume. Nothing else changes.

## Run modes

fio 2 is one program with two run modes. Which machine runs which mode is configuration, not a different build.

Every machine can run both providers. Claude and Codex are installed on the Sprites as well as on your own machines, so cross-provider work does not depend on the laptop being awake. Provider and machine are two separate choices for each run.

| Mode | Runs | Typical machine |
| --- | --- | --- |
| Leader | The core (store, ops, events), the interface, the driver, and its own workers | One Sprite, always reachable from the phone |
| Worker only | Workers that connect out to the leader, claim tasks and run provider CLIs | A second Sprite, the laptop, a Linux box |

There is exactly one leader and any number of worker-only machines. A worker-only machine needs the leader’s address, a token, and whichever provider CLIs are signed in on it. The leader running alone on a laptop, with no other machines, is the development setup.

Placement picks a machine for each task from what the task needs (a checkout, a signed-in provider, expected length) and which workers are online. Longer and heavier jobs prefer the laptop or the Linux box when they’re awake. Light work stays on the leader.

### Where the brain lives

The wish: at the laptop everything runs there, on the phone you talk to the Sprite, and both look the same. The way to get it is to treat “the brain” as two parts. The store and interface have one home at a time. The driver’s thinking and the work are sessions, which are disposable and can run on any machine.

| Setup | Home of the store | Where thinking and work run | Notes |
| --- | --- | --- | --- |
| Local only | Laptop | Laptop | Leader mode alone. Nothing else exists. Not reachable from the phone when the laptop sleeps. |
| Home on the Sprite, work follows you (recommended) | Sprite | Laptop when it is online, otherwise the Sprite or a worker Sprite | Phone always works. One store, so nothing to sync. The laptop needs a network to reach the Sprite. |
| Movable home (later) | Whichever machine you pick | Any | A “move the brain here” handoff copies the store and fences the old leader. Only one leader is live at a time. |

Not planned: two live leaders that sync with each other. It is the hard version and buys little for one person.

What this asks of the design: the driver is placed like any other run (a “prefer where I am” rule), the store can be exported and imported whole, and a leader holds a fence so a stale one cannot write.

## Proactivity and attention

The system speaks first in exactly four cases. Each one is a trigger that wakes the driver, and the driver writes one message.

| Case | Trigger | What you get |
| --- | --- | --- |
| Digest | Time (weekday mornings, or when you open the app after hours away) | What moved, what’s waiting, per stream. One message. |
| Needs you | A decision is asked | A card in the conversation, an entry at the top of the board, and a push if you’re away. |
| Check-in | An event the plan didn’t expect: a worker went offline, a task failed twice, a run is far over its usual time | What happened, what it will do by default, and the alternative. |
| Done | A stream reaches its goal, or something you asked for by name finishes | One line with the result and a link. |

Everything else is silent and shows only on the board and the task list. Three rules keep it quiet:

- **Batch.** Routine progress waits for the next digest.
- **Default and proceed.** A check-in states what happens if you don’t answer. Only a decision blocks.
- **One ask per thing.** A decision appears once. Reminders are a setting, not a habit.

“Since you were here” is computed from the event stream and your device’s cursor, so the phone and the desktop each know what you’ve already seen.

## Open questions

- [ ] **Where does the driver run?** Decided 2026-12-18: as a provider CLI session on your subscription, on the Sprite beside the core. An API-key fallback for when no worker is awake is deferred.
- [ ] **Does the conversation split by stream?** Decided 2026-12-18: a main conversation plus a thread per stream.
- [ ] **Non-software streams.** A study plan or research stream has no repo. Is a worker with a browser and files enough, or do those need their own task roles?
- [ ] **What carries over from fio 1?** Its watch loop, proposals and releases map onto triggers, decisions and tasks. Decide per feature: port, or drop.
- [ ] **Where does the core run first?** Decided 2026-12-18: on a Sprite, as fio 1 does. The Sprite holds the core, the interface and the driver, and also runs lighter work as a worker. The laptop is a second worker for larger, longer jobs. Runs are local-first: nothing defaults to a vendor’s cloud.
- [ ] **Push notifications.** Web push from the PWA is assumed. iOS allows it only for an installed PWA.

* [ ] **Waking a sleeping Sprite.** A Sprite sleeps about 20 seconds after its last request (measured for fio 1). Time triggers need something to wake it: an outside ping on a schedule, or the laptop worker’s open connection.
* [ ] **Placement between the two workers.** What counts as “larger”: expected duration, a needed checkout, or you saying so? And what happens to a laptop job when the lid closes: wait, or move to the Sprite.
