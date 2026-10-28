# Product notes

What fio is for, what might set it apart, and what is table stakes. Claims here are hypotheses
until the "How we'd know" column has evidence. Ideas are tracked as issues; this page is the
summary.

## Who it is for

One person who develops and maintains a handful of GitHub repositories and wants a single
place to work on them from any device: a phone on the move, a tablet on the couch, a laptop at
the desk. The first user is the author.

## Why it exists

Vendor assistants ("dots"-style agents) are arriving, but each is tied to one provider, one
surface, and one idea of what an agent should do. fio is the author's own: it knows the repos,
runs on whichever model fits the task, and stays a single conversation that accumulates
context instead of a pile of chats.

## Platforms

One web app, installed from the browser, with layouts that follow the window width.
- **Phone**: the dashboard fills the screen. The Chat button in the header opens the chat
  full screen, with a way back to the dashboard.
- **Tablet and desktop (768 px and wider)**: the dashboard in the middle and the chat as a
  pane on the right that can be closed. The chat starts open at 1280 px and wider; each
  device remembers whether it was open.

Layouts respond to width, not device type.

## UI reference

fio started as a self-hosted "dots" assistant: one chat thread, modeled on the ChatGPT desktop
app without its conversation list, with status panels beside it. Most of what the author
wanted from it was repo work, so the attention dashboard became the main view and the chat
moved to a side pane.

The dashboard, top to bottom: a pause banner when paused, a health line (model, last tick,
workers, running and queued jobs, failures, context), filters by repo, kind, and tag, then
Needs you, In flight, Releases, Repos, Since you were here, and Research. Details
(environment, context, connectors, outputs, records, watch log, jobs) sit at the bottom.

The chat keeps from the reference:
- One continuous thread with iMessage-style bubbles: the user's on the right in a solid
  color, the agent's on the left in a muted card, grouped with timestamps between groups
  ("Oct 18 2:51 PM").
- Replies that quote an earlier message as a small line above the bubble.
- Short follow-up bubbles from the agent when it does several things, not one long block.
- A composer at the bottom with attach and send, and a "jump to latest" button when scrolled
  up.
- Reactions on a bubble.

Dropped from the reference: the sidebar of conversations, projects, and recents. There is one
conversation with the capo. Owner consoles (below) are not chats in a list.

## Owners

Planned; not built. Decided with the author on 2026-10-27 as the direction for how repo work
is organized; the details will change as it is built.

The capo stays the system-wide manager: the one chat thread, the rules every repo shares, and
routing. Each managed repo, and each long-running topic that is not one repo, gets an
**owner**: an agent that holds that repo's work.

An owner holds:
- **Autonomy**: the per-repo rules that exist today (act, ask, or off for each step of the
  watch loop, merge method, harness, the large-diff threshold). The fixed rules stay the
  capo's and always ask: contributor work, release changes, changes to CI, secrets or
  deploy, repeated failures, and fio's own self-rules.
- **Repo tasks**: work only that repo needs, each with a trigger (a merge to main, a release
  PR, a schedule) and its own act or ask setting. Example: regenerate the release PR after a
  merge to main.
- **Harness**: the owner works on one harness; reviews of its PRs still go to the other one.
- **Memory**: the learned repo profile, a running summary, and its queue.
- **Subagents**: it may start its own, with models and effort from the profile table.

Owners extend resident lanes: a lane drains batches of building work in one resumed session
per repo; an owner keeps its session for as long as it has work and adds the rules, tasks,
and console above.

**Where owners run.** Owner state lives in the capo's database on the Sprite, so the Owners
section and every console open from any device. The owner's session runs on a worker, which
claims it like a job and holds it while there is work. Claude Code and Codex keep session
files on the worker's disk, so an owner stays on the worker that holds its session. If it
moves (the Mac sleeps, a Sprite worker takes over), it starts a new session from its profile
and summary, the same way lanes roll today. "Persistent" means the identity, rules, and memory
persist; the process does not.

**Consoles.** Each owner has a console in the style of the Claude Code and Codex terminal
UIs: a monospace transcript of tool steps, diffs, subagents, and text, with numbered prompts
for questions and writes, and a status line (harness, context, session, the merge rule). A
console is reached from the Owners section, not from a list of chats. The capo's thread shows
owner work as short summaries that link to the console, so decisions stay in the one
conversation. When an owner's worker is offline, its console still opens and says so.

**Staging.**
1. Owners as long-running lanes with read-only consoles built from job events. Questions and
   writes come back as attention items and confirm cards; a note to an owner goes in as its
   next queued item, through the capo.
2. Live input to a running session, if step one shows owners are worth what they cost to keep
   running. The worker protocol is pull only, so messages reach a worker in the response to
   its events post, or through an inbox it long-polls while an owner is live. Each harness
   needs its streaming-input or resume mode instead of one prompt on stdin.

## Where fio runs

Two places, from the same code, with no fork. Every external dependency (GitHub token,
provider keys, data directory, port, auth token) comes from configuration with local
defaults, read once at startup.
- **Locally on the Mac**, for work: `npm start` serves the app on localhost with data in a
  local directory. GitHub access comes from the `gh` CLI already signed in; provider
  credentials from local files or `claude`. The phone can reach it over Tailscale (private
  network, no public URL, no app token; Tailscale Serve adds the HTTPS the PWA wants). Only
  up while the Mac is awake; a Mac mini or `caffeinate` fixes that.
- **On a Fly Sprite**, for personal use: the parole deploy pattern (`scripts/deploy.sh`,
  `scripts/install.sh`, service on port 8080, data in `~/data`, token auth for the public
  URL, backups).

Target architecture (not built yet; the local run is the first-class target today): the
capo always runs on a Sprite, so the chat and dashboard are reachable regardless of the Mac.
It uses the Mac's capacity for most work when the Mac is available and falls back to its own
Sprite or another Sprite otherwise. The Mac is a worker, not the host: a small worker agent on
the Mac connects out to the capo and holds the connection (no inbound exposure), or the Sprite
joins the tailnet. Workers heartbeat; placement prefers the Mac worker when its heartbeat is
fresh.

Design in place now: a `Runner` interface (`run(job)` gives a stream of events and a result)
with `LocalRunner` as the first implementation, a `Runners` registry, and a small placement
function that picks a runner from the job's declared needs (repo access, credentials,
isolation, expected duration) and what is available. Each job records its place so the
subagents panel can show it. The capo itself stays in one place; only jobs move.

Sprite facts measured on the parole Sprite (2026-10-23), to read at startup rather than
assume: 8 cores with real parallelism, 8 GB RAM with no swap and no cgroup limits, 99 GB disk
at about 150 MB/s, Linux 6.12. Capacity is not the constraint. Two things are:
- A Sprite sleeps about 20 s after the last request and nothing runs while asleep. An open
  TCP connection keeps it awake, so the chat's streaming connection holds the capo awake while
  the UI is open; a job POSTed to a worker Sprite with the request held open holds the worker
  awake. A self-ping would also work but pays compute around the clock (roughly $2.50 a month
  idle).
- With no swap and no limits, fio caps its own subagent concurrency and memory. `LocalRunner`
  reads the CPU count and free memory where it runs.

## How work gets done

Decided with the author on 2026-10-23; the rules are a starting point and will change.
- **Most repo work runs without asking.** Issues and PRs plus the repo carry enough context.
  The watch loop turns state into work: an open issue gets implemented, an open PR gets
  reviewed, failing checks get fixed, conflicts get resolved, a ready PR gets merged.
  `decide` returns act, ask, or skip with a reason, erring toward ask: contributor issues and
  PRs, release-bearing changes, blocked items, changes touching CI, secrets or deploy, large
  diffs, and repeated failures ask first; epics, research, and explorations are skipped.
  Per-repo settings (since 2026-10-24) set each step to act, ask, or off: by default a
  private repo implements only p1 issues sized small or medium unattended, and a public repo
  asks on everything but checks, reviews, and marking ready. Asks are yes or
  no buttons in the Watch panel, capped per tick so a backlog does not flood it.
  In fio's own repo (`FIO_SELF_REPO`, default joshrotenberg/fio), a merge that changes how fio
  decides or ships itself always asks: the decide rules, profiles, prompts, the watch loop,
  deploy and self-update code, `skills/`, `scripts/`, `bb.edn`, and `.github/`. fio can
  implement and review those changes on its own, but they land only with the person's OK.
- **Spread the load across harnesses.** Claude and Codex are used about equally, and both
  monthly budgets should stay alive. Round robin between the harnesses the available workers
  can run is the starting rule; weights and budget awareness can follow.
- **Every worker gets the same work-style rules**, kept as files under `skills/` and injected
  into each job: conventional-commit prefixes on commits, issues, PRs and branches; an empty
  draft PR claims the issue before implementation starts, with a body in a fixed structure
  (summary, plan, done when, verification) kept current; formatter, linter and tests before
  every push; no em dashes; the report fields at the end.
- **Every PR gets a review cycle, by the other harness.** Claude builds, Codex reviews, and
  the reverse. A PR stays a draft while it needs a review, its checks fail, it has no commits,
  or it has conflicts; when none of those hold it is marked ready and merged, barring a
  specific reason not to. One GitHub account cannot approve its own PR, so fio tracks review
  state itself; a second account for the agents would make GitHub's own review state usable.
- **Hermetic context.** A worker runs an agent with only the context the platform forces and
  the context fio provides: a rebuilt environment from a short allowlist, no user-level
  settings, hooks, MCP servers or memory, only the repo's own project settings and files.
  This matters twice: a Sprite has no ambient context to lean on, and the laptop has too much.
- **Model and effort come from a profile, not from the capo's judgment.** Each action has a
  default profile (harness, model tier, effort): implementing an issue and reviewing a PR get
  a strong model at high effort; fixing checks and resolving conflicts a mid tier at medium;
  merging and other mechanical steps the cheapest tier at low; research and summaries a mid
  tier. The profile is recorded on the job and shown in the panel, a job's input can override
  it, and a failed attempt retries one step up. The capo is a broker, so it chooses by table
  rather than per job; that keeps spend predictable and makes a wrong choice easy to find.
  Open question: whether to let the capo lower a profile for trivial issues once there is a
  record to tune against.
- **One source of truth.** The capo's database holds the conversation, jobs, work, and later
  the records; Sprites and the Mac are capacity.
- **fio improves itself.** fio manages its own repo, so its backlog goes through the same
  loop as any other. The capo should understand the system it runs: know the architecture,
  see its own failures, file issues on fio for fixes and for improvements alike, and assign the work to workers. The aim is a tool
  that becomes relatively self sufficient, with the person confirming direction rather than
  doing the work.

## Table stakes

- A chat with an LLM that streams replies.
- Reading GitHub: issues, pull requests, checks.
- Installable as a PWA.

## Differentiators

|                              | What it means                                                                                                                                                                                                     | Why it might matter                                                                                                                            | How we'd know                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **One conversation**         | There is exactly one thread. It is persisted on the server, continues across devices, and is summarized rather than restarted when it grows long.                                                                 | Multiple chats scatter context. A person has one working memory; the agent should too.                                                         | The author never wants a "new chat" button; old context is useful rather than noise.           |
| **Status panels, not chats** | Beside the chat: environment, context usage, connectors, outputs, changes (PRs and commits with status), running subagents, and a dashboard of the managed repos. Panels show state; they are not places to talk. | Dashboards answer "where do things stand" faster than asking. The Claude Code desktop sidebar is the model.                                    | The author opens panels to check status instead of asking the agent.                           |
| **Multi-provider subagents** | The capo (main agent) runs on one provider. Subagents run on any provider and switch by task, cost, latency, or availability. One interface covers structured output, streaming, and tool use.                    | No single vendor is best at everything, cheapest for everything, or always up. Switching has to be a property of the design, not a later port. | Subagent runs show up on more than one provider; a provider outage degrades rather than stops. |
| **Development-focused**      | The core job is developing and managing a handful of repos: triage issues, open and review PRs, run checks, research ideas, keep notes. Read operations are free; write operations ask first.                     | General assistants are broad and shallow about code work. A narrow agent can know the repos.                                                   | Most of the conversation is about the repos; write operations are confirmed and rarely wrong.  |

## Principles

- **One manager conversation.** One chat thread with the capo: no chat list, no "new chat".
  Owner consoles are work views of one repo each, reached from the Owners section, and what is
  decided in them is summarized into the thread. Context is managed, not discarded.
- **Panels show facts.** Counts, states, names, times. No scores or streaks.
- **Read freely, write with confirmation.** Any GitHub write (comment, label, PR, merge) is
  proposed and confirmed in the chat before it happens.
- **Providers are swappable.** No provider-specific type crosses the transport boundary.
- **No overclaiming.** fio does what it says: reads repos, drafts, runs checks, researches. It
  does not promise to replace review or judgment.
- **Plain prose.** No em dashes, no marketing tone, in the app and in the repo.

## Landscape

A general impression, not a researched review.
- **Vendor "dots" assistants**: one provider, one surface, broad scope.
- **Claude Code desktop**: the sidebar panels are the model for fio's panels; sessions are
  many, not one.
- **GitHub Copilot agent / Copilot Workspace**: repo-scoped, GitHub-hosted, one provider.
- **OpenHands, Aider, and similar**: coding agents that run tasks; not a persistent single
  conversation with status.

## Open questions

- How much of the conversation history to keep verbatim versus summarized, and where the
  summary lives.
- Whether subagent output belongs in the single conversation or only in panels.
- Which provider is the default capo once more than one is wired.
- Whether an owner's cost (a session kept between items, a worker slot held) pays for itself
  against cold jobs. The lane report is the first evidence.
- How an owner is handed to a different worker when its session's worker is offline: wait,
  move automatically after a set time, or ask.
