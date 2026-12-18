# fio 2 handoff

Written 2026-12-18 for the session that takes fio 2 from design to code.
Everything the design produced is in this folder. Read this file first, then
`design.md`.

## What fio 2 is

One place for all of Josh's work with agents: a conversation and a dashboard
over the same records, proactive as well as reactive, with Claude and Codex
both working on shared context. It replaces the current fio (TypeScript),
which stays untouched on a branch.

## Your job

You are the project session. Do not build everything yourself. Split the work
and keep it moving:

1. Run package A (the skeleton) first, alone. Its brief is in `briefs.md`.
2. When A's facility template and MCP endpoint have merged, start packages
   B, C, D and E in parallel, one session each, each with its brief.
3. Review what comes back against `design.md`, and keep `design.md` true:
   tool names and record shapes change there first, then in code.
4. At the end of M1 (package B done), fio takes over. From then on the work
   in "Stage two" of `design.md` is done by agents that fio runs, with an
   ordinary Claude or Codex session as its leader through the fio plugin.

Tell Josh when A is done, when M1 is done, and whenever a brief turns out to
be wrong. Otherwise keep going.

## Work the way fio will work

Josh's idea, 2026-12-18: run the build itself in fio's shape, so the move
into fio is a change of host and not a change of method.

| fio role | During bootstrap |
|---|---|
| Leader | You, the project session |
| Owner | One long-running local session per subject, started by you. Each keeps its own notes and is the only one that works on its subject |
| Task | A short session an owner or you start for one thing: a review, a spike, a check. It reports back and ends |

Suggested owners to start with: `fio-core` (package A, then the conventions
and Activity), `agents` (package B), `gen_agent_server` (package C, in that
repository), `plugin` (package D), `screens` (package E). Reviews by the
other provider are tasks.

Each owner keeps a short notes file in the repository under
`docs/fio2/owners/<name>.md`: what it is responsible for, what is in flight,
decisions it made, and what the next session needs to know. This is the
owner's context, and it is what moves.

Moving an owner into fio, once the agents facility can hold it:

1. The owner brings its notes file up to date and stops.
2. A named agent for it is started in fio with the right persona and working
   directory, and is given the notes file as its brief.
3. The local session is retired. From then on you reach that owner through
   fio's tools.

Move `agents` first, since it is the facility that makes the move possible,
then the others as they become quiet enough to hand over. When the Owners
and Context facilities exist, the notes files move into them.

## What is in this folder

| File | What it is | Status |
|---|---|---|
| `design.md` | Detailed design: agent kinds, nodes, layers, facilities with records and tools, conventions, storage, screens, work packages, milestones, open questions | Source of truth |
| `briefs.md` | One brief per stage-one package (A to E), plus shared rules | Ready to hand out |
| `facilities.md` | The earlier backend-agnostic design: what Josh should experience, facilities, records, proactivity rules | Background. Where it differs from `design.md`, `design.md` wins |
| `plan.md` | The earlier staged plan: ground rules and settled decisions | Ground rules still hold. Its milestone list is superseded by `design.md` |
| `mockups/` | Screens as pictures and as source | Reference for layout and wording, not a spec |

## Decisions already made

All by Josh on 2026-12-18. Do not reopen them without a reason he would care
about.

| Topic | Decision |
|---|---|
| Stack | Elixir and Phoenix LiveView, latest stable Elixir and OTP. TypeScript was considered and dropped |
| Base | A fresh app built on gen_agent_server, porting from custode. Not a continuation of custode, and not the old fio |
| Repository | This one. Park the current `main` on a branch (`fio-1`) and start from scratch. Carry this `docs/fio2` folder into the new tree |
| Agent kinds | Leader (one per node, the main interface), owners (long running, one subject each: a repository, a set of them, or a topic), tasks (one-offs that report back). All are just sessions; the rules are soft |
| Nodes | Every node is a full node with every facility. Nodes are aware of each other and can interact; they do not share one live view. One conversation per node |
| Interface | A clean Elixir core with MCP on top of everything, one namespace per facility. The leader can be an ordinary Claude or Codex session |
| Order | The agents facility first. Then fio builds the rest of itself |
| Placement | General purpose goes into gen_agent_server. fio-specific goes here. Facilities are written to be liftable but start inside fio |
| fio builds fio | A core tenet from the start. The leader can see and change every setting, and fio fixes its own bugs, restarting when it must |
| Providers | Claude and Codex on every machine, on Josh's subscriptions through their command line tools. API keys are deferred. fio must also run with only one of them, or any single gen_agent backend (see design.md, Three kinds of agent) |
| Bootstrap | Local on the laptop. No Sprite until the phone screens matter (proposed: M3) |
| External facilities | None for now: no push notifications, no connectors, no sign-in service |
| The React prototype | Closed (pull request 173). Reference only |

Still open, with a proposal in `design.md`: how the leader flips between an
outside session and one fio runs; how much of custode's code ports as code
and how much only as design; how a sleeping Sprite runs schedules.

## Repositories

| Repository | Use |
|---|---|
| `joshrotenberg/fio` | Where fio 2 is built |
| `genagent/gen_agent_server` | The agent runner fio embeds. Package C adds to it. Start with its `README.md` and `docs/LAYERING.md` |
| `genagent/gen_agent` | The core under it. The Claude and Codex backends live in its `integrations` folder |
| `genagent/custode` | Josh's earlier attempt at this product. Lift from it: attention (`design/007-attention.md`), gates, spend ledger, storage doctrine (`design/002-storage-doctrine.md`), LiveView components. Read `design/010-back-to-the-dashboard.md` to see why restarts have failed before |

Other libraries of Josh's that fit: `snodo` (MCP), `gh_ex` (GitHub), `git`,
`claude_wrapper`, `codex_wrapper`, all on Hex.

## Rules for the work

- One slice per pull request, with tests. Tests use a fake backend and make
  no provider calls.
- Each pull request is reviewed by the other provider or a reviewer agent
  before it merges.
- Lift before you write. Say in the pull request whether you ported code or
  design, and from where.
- No side doors: if a screen can do something an agent cannot, a tool is
  missing.
- Everything needed after a restart is on disk before a call returns.
- When a brief or the design is wrong, stop and say so. Do not design around
  it silently.

## The risk to watch

custode's design note 010 counts about eight earlier restarts of this idea
that never became a daily driver. The guard in this plan is that fio is in
daily use, on itself, at the end of M1, before most of it exists. If M1
starts to slip, cut scope from A and B before adding anything.

## How Josh likes to work

- Short, structured answers: tables and bullets.
- Experience first: he wants to be a user of each milestone before the next
  one starts.
- He decides direction, placement and anything irreversible. The session
  decides everything else and reports it.
