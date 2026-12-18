# fio 2: staged plan

Dec 18, 2026 · @Josh Rotenberg

> Superseded in part on 2026-12-18. The milestone order, the agent kinds, full nodes and the work split are now in [fio 2: detailed design and work packages](design.md). The ground rules and the settled decisions below still hold.

## Summary

fio 2 is built in Elixir with Phoenix LiveView, in the fio repository, experience first. Each milestone ends with something you use yourself, on your phone and your laptop, before the next one starts. The design it builds is in [fio 2: facilities design](facilities.md), and the screens are in the [mockups canvas](mockups/README.md).

| Milestone | What you can do when it is done | Facilities | Size |
| --- | --- | --- | --- |
| M0 Skeleton | Open the new fio from the Sprite and see it answer real requests | Op contract, store, events | Small |
| M1 Talk to it | Chat with the driver from your phone, and history survives restarts | Conversation, Driver | Medium |
| M2 Delegate | Ask for work in chat, watch it become a task and a run, and read the result. The first project is fio itself | Streams, Tasks, Workers (same release) | Large |
| M3 Two providers | Claude builds, Codex reviews, both read the same context, all in one place | Context, routing | Medium |
| M4 Needs you | Get a decision in the app, tap it, and the work continues | Decisions, Attention, policy | Medium |
| M5 Speaks first | Get the morning digest, scheduled checks and check-ins without asking | Scheduler, Attention | Medium |
| M6 More machines | Add your laptop as a worker, and work follows you there | Workers (worker-only mode) | Medium |
| M7 Live on it | Do all your daily work on fio 2 for a week, then choose what comes next | All | Gate |

Sizes are relative guesses, not time estimates.

## Ground rules

- **fio builds fio.** From the start and for good. The main conversation is the steward of the tool itself: it can see and change every setting, and it fixes its own bugs, even when that means a restart to pick up the change.
- **Usable at every step.** A milestone is done when you have used it for real, not when the code merges. Each one has an exit test written as something you do.
- **One release, one place first.** Everything runs in one release on one machine until the core facilities work. The split into leader and worker-only machines comes in M6. Workers still claim work through ops from day one, so the split is a move and not a rewrite.
- **Everything goes through the op contract.** The screens, the driver and the workers all use the same ops, whether LiveView calls them in-process or a worker or another agent calls them over HTTP. No side doors.
- **A clean start in the same repository.** This is still fio. What is there now is parked on a branch and the new tree starts from scratch. Anything carried over is vetted first.
- **Nothing external for now.** No push notifications and no connectors. Attention lives inside the app until the core is solid.
- **Small pull requests, each reviewed.** One slice per pull request, with tests, reviewed by the other provider or a reviewer agent before merge.
- **Driver on your subscriptions.** The driver and workers run the Claude and Codex command line tools. API keys are deferred.
- **Cross-provider anywhere.** Claude and Codex both run on the Sprites and on your own machines. Which provider takes a run and which machine it runs on are separate choices.

## Building blocks you already have

A first pass from each project’s README and package page on 2026-12-18. The code itself is vetted in M0.

| Library | What it gives fio 2 | Where it lands |
| --- | --- | --- |
| gen\_agent\_server (on gen\_agent) | Named agents that persist and resume, personas, jobs with a lifecycle, a change feed with cursors, usage totals, and HTTP and MCP faces. Claude and Codex backends | The Workers facility and the driver’s session, M1 to M3. Run on a second machine it is most of worker-only mode in M6 |
| claude\_wrapper, codex\_wrapper | The command line tools wrapped for Elixir | Under the backends |
| custode | Gates and grants, asks with suggested replies, cadence, sensors that wake an agent only on change, budgets, and a LiveView console | Prior art for Decisions and policy (M4), the Scheduler (M5) and the screens |
| snodo | MCP servers and clients | The MCP face on the op contract, later |
| gh\_ex, git | GitHub and git from Elixir | fio builds fio, from M2 |

What fio 2 still has to own: the conversation, streams, tasks, shared context, decisions and the screens. gen\_agent\_server runs the agents, and fio decides what they work on.

To check in M0:

- Embed gen\_agent\_server in the same release as a library, or run it beside fio and call it. Embedding is the default.
- Its agent state lives in JSON files and fio’s records in a database. Decide whether that is fine or one store is wanted.
- Its task records are experimental and overlap fio’s Tasks. The default is that fio owns tasks and uses only its jobs.
- Leases and claims are planned there but not built. fio needs them by M2.
- It depends on gen\_agent\_claude and gen\_agent\_codex, whose repositories show as archived. Confirm where those backends live now.
- custode sits on oban\_claude, a different base. Lift its designs first, and its code only where it fits on gen\_agent.

## Milestones

### M0 Skeleton

Goal: the smallest real back end behind the prototype you already have.

- Park the current fio on a branch and start a fresh Phoenix project on main. The mockups are the design reference; the React prototype is not carried over.
- Vet the building blocks above in code, gen\_agent\_server first, and settle the open checks listed there.
- Records and the op contract as plain modules with schemas, so describe is generated from them.
- A store for the records with an event log and a sequence cursor. Everything persists, because a sleeping Sprite drops whatever is only in memory.
- Ops reachable two ways: in-process for the screens, and over HTTP with bearer tokens for anything outside.
- A first LiveView screen that updates from the event stream.
- One release running on a Sprite. A short spike confirms both command line tools run under it there, and how the live connection behaves when the Sprite sleeps and wakes.

Exit test: you open fio 2 on your phone, served from the Sprite, and the board shows records that were written through request.

### M1 Talk to it

Goal: one conversation with a driver that remembers.

- Everything chat: send, streamed reply, history, reconnect after the Sprite sleeps.
- Driver runs as a Claude command line session on the Sprite, resumed between turns.
- The driver reads and writes through ops only, so its actions show up as events.
- Screens: Everything (design C), phone chat.

Exit test: you hold a conversation from your phone across a day, the Sprite sleeps and wakes in between, and nothing is lost.

### M2 Delegate

Goal: chat turns into tracked work.

- Streams, tasks, runs and steps, with leases so a stuck run is noticed.
- Supervised workers in the same release run Claude jobs in checkouts on the Sprite.
- A thread per stream, and the driver routes a message to the right one.
- A fio stream that exists from the first day. The driver can read and change fio’s own settings through ops.
- Self-update: after a fix to fio merges, fio loads the new code without stopping where that is safe, and otherwise rebuilds and restarts itself. Either way it reports back in the conversation.
- Screens: tasks pane, board, stream thread, run trace.

Exit test: you report a small bug in fio to fio. It makes the task, fixes it, gives you the pull request link in the fio thread, and after the merge it restarts and tells you it is back.

### M3 Two providers

Goal: the cross-provider promise, in one place.

- Codex as a second provider, on the Sprite beside Claude.
- Shared context per stream (plan, decisions, findings, history) that every run reads and writes.
- Routing rules: reviewer is the other provider, and fall back when one hits a limit.
- Screens: shared context, run trace with handoff.

Exit test: Claude builds, Codex reviews without being re-briefed, Claude amends, and you see all three runs in one trace. Then you swap the roles and it works the same.

### M4 Needs you

Goal: it asks well, and only when it should.

- Decisions with options, a recommendation and what happens if you do not answer.
- Policy: act, ask or off per kind of action, with a per-stream override.
- Needs-you inbox in the app, with a count you can see at a glance. No push notifications yet.
- Screens: needs you, decision, act or ask grid.

Exit test: a merge request shows up in Needs you on your phone, you tap Merge, and the stream moves on. A second stream set to “act” merges without asking.

### M5 Speaks first

Goal: proactive, within limits you set.

- Scheduler: time, interval and event triggers, created from chat or the schedules screen.
- Morning digest, check-ins when a plan breaks, and quiet hours.
- Waking a sleeping Sprite for a due schedule.
- Screens: schedules and rules, digest in Everything.

Exit test: for three days running you get a correct morning digest and an hourly pull request watch, and nothing wakes you in quiet hours.

### M6 More machines

Goal: the same release in a second run mode.

- Worker-only mode: a machine dials out to the leader with an address and a token. HTTP first; joining machines as connected nodes is tried here as the alternative.
- Capabilities decide the machine: checkouts, signed-in tools, size of the job.
- Driver turns and jobs prefer the laptop when it is online (“work follows you”).
- A machine that sleeps mid-run gives up its lease, and you get a check-in.
- Screen: where work runs.

Exit test: you add your laptop with one command, a long job lands there, you close the lid mid-run, and fio moves or waits sensibly and tells you which.

### M7 Live on it

Goal: decide with evidence.

- fio has been its own first project since M2. Now move the rest of your daily work onto it for a week, starting with one more real project.
- Keep a friction list as you go. fio fixes what blocks daily use.
- At the end, choose the next stage from the Later list.

## Later

Not scheduled. M6 picks from this list.

- Phone notifications.
- Connectors beyond the command line tools, such as mail and calendar.
- Movable home: export and import the whole store, with a fence so only one leader is live.
- More providers (Gemini, local models) and an API key fallback for the driver.
- Non-software streams, such as research and reading plans, as first-class templates.
- An MCP face on the op contract, so other agents can drive fio 2.
- Hosting banco or regia style ops, if those projects come back into focus.
- Ideas the BEAM opens up: machines as one cluster, a live view of every running agent process, and hot updates as the normal way fio changes itself.

## Decisions before M0 (settled 2026-12-18)

| Decision | Answer |
| --- | --- |
| Where the code lives | The same fio repository. Park what is there on a branch and start from scratch, with no `v2` folder |
| What carries over from fio 1 | Whatever is useful, after vetting each piece |
| Where the brain lives | One bundle in one place first. The split across machines comes once the core facilities work (M6) |
| Phone notifications and other external facilities | Held for later |
| First real project | fio itself. fio builds fio is a core tenet from the start |
| Stack | Elixir and Phoenix LiveView, chosen over TypeScript. The costs were weighed and accepted for what the BEAM opens up |

## Handoff

- A code session in the fio repository takes M0 and M1, working from this plan, the facilities design and the mockups.
- From M2 on, fio’s own conversation takes over more of the building, one fix at a time.
- This thread stays the design thread: mockup changes, open questions and the review at each exit test.
- The earlier [milestone plan on regia](https://claude.ai/artifact/PyLECjMvMuYce67srB7YJX) is replaced by this one. Its React prototype is reference only now.
