# fio 2: session briefs for stage one

Dec 18, 2026 · @Josh Rotenberg

## How to use these

Each brief is written to be pasted into a new session as its whole instruction. A session needs the brief, the shared rules below, and read access to [fio 2: detailed design and work packages](design.md), which is the source of truth for records and tool names.

Order: A runs first and alone. When A’s facility template and MCP endpoint have merged, B, C, D and E can run at the same time.

The open items were settled on 2026-12-18. Bootstrap is local on the laptop. A Sprite comes later, when the phone screens matter.

## Shared rules for every session

- Repositories: `joshrotenberg/fio` for A, B, D and E. `genagent/gen_agent_server` for C.
- Toolchain: the latest stable Elixir and OTP when the skeleton starts, pinned in the repository.
- One slice per pull request, with tests. Tests use a fake backend and make no provider calls.
- Every pull request passes format, compile with warnings as errors, credo, tests and dialyzer, the same five checks custode’s CI runs.
- A pull request is reviewed by the other provider or a reviewer agent before it merges.
- Tool names and record shapes come from the detailed design. To change one, change the design doc first and say so in the pull request.
- Public functions of a facility take and return plain data only.
- Lift before you write. Each brief names the module to read first. Port code where it fits and port the design where it does not, and say which in the pull request.
- Nothing external: no push notifications, no connectors, no sign-in service.
- When something in the brief turns out to be wrong, stop and report it. Do not design around it silently.

## Brief A: skeleton

**Goal.** A fio node that runs locally, answers tool calls from an outside session, and gives every later facility one way to declare itself.

**Build, in this order.**

1. Park the current `main` of fio on a branch named `fio-1` and start a fresh tree on `main`. Do not delete history. Close nothing; report what you parked.
2. A new Phoenix application named `fio`, with LiveView, Bandit, Ecto with SQLite, and daisyUI and Tailwind loaded without a Node build step, as custode does in `lib/custode_web/layouts.ex`.
3. Node identity: a name set in configuration, shown by a `nodes_self` tool, and used as the prefix of every record id.
4. The facility template. One macro or behaviour that lets a module declare a tool next to the function it calls, with a name, a description, input and output schemas, and which access levels may call it. This is the most important deliverable of the package: B, D and E build on it.
5. The MCP endpoint, generated from those declarations, served over HTTP with snodo, with bearer tokens for the three access levels. Check Host and Origin as gen\_agent\_server does.
6. The result shape and the error shape from the design’s conventions, enforced in one place.
7. A minimal Activity facility: append an event, `activity_tail`, and a PubSub broadcast on every append. Every tool call writes one event.
8. A fake-backend test setup that later facilities reuse, and CI with the five checks.
9. A release that starts on the laptop with one command. Add nothing that would stop the same release running on a Sprite later.
10. One LiveView page that shows the activity tail updating live. It is a smoke test, not a design.

**Read first.** In gen\_agent\_server: `lib/gen_agent_server/mcp.ex` for how tools, schemas and tokens are declared today, and `lib/gen_agent_server/mcp/schemas.ex`. In custode: `design/002-storage-doctrine.md`, `lib/custode/feed.ex` for the activity stream, and `.github/workflows/ci.yml`.

**Do not.** Embed gen\_agent\_server (that is B). Build screens beyond the smoke test. Carry over any code from fio 1 without listing it and why.

**Done when.** From a laptop session, a `nodes_self` call reaches the local node and the call appears in the live activity page. A second facility can be added by writing one module and no MCP code.

**Report back.** The template’s final shape with a worked example, the steps to run it, and anything in the design that did not survive contact.

## Brief B: agents

**Goal.** fio runs Claude and Codex sessions. This is the facility everything else stands on, and fio starts building itself as soon as it works.

**Build.**

1. Add gen\_agent\_server as a dependency with the Claude and Codex backends from the gen\_agent repository’s `integrations` folder, and start it under fio’s supervision tree with a file store and a job log on disk.
2. Expose its operations as fio tools under the `agents_` prefix, through A’s template, calling the `GenAgentServer` facade only. The list is in the design’s Agents section.
3. Add to every agent a kind (leader, owner or task) and the parent that started it. Use labels in gen\_agent\_server if package C has landed, and a small fio table keyed by agent name if it has not.
4. Map fio’s three access levels onto gen\_agent\_server’s admin and runner tokens. Scoped access for owners depends on C; until then owners use runner access and the gap is written down.
5. Starter personas: a Claude builder, a Codex builder, a Claude reviewer and a Codex reviewer, in configuration and not in code.
6. `system_doctor`, with one check to start: each provider’s command line tool is installed and logged in. A logged-out provider must be loud, in the tool result and on the smoke page.
7. Job changes flow into Activity, so a running job is visible live.
8. Restart behaviour: named agents resume their sessions, and a job cut off by a restart is marked lost and reported, never replayed.

**Read first.** In gen\_agent\_server: `README.md` in full, `docs/LAYERING.md`, `lib/gen_agent_server.ex` for the facade, and the tests `runner_access_test.exs`, `job_changes_test.exs` and `job_store_reload_test.exs`. In custode: `design/011-provider-session-continuity.md` for what goes wrong with resumed sessions.

**Do not.** Build owners or tasks as facilities (stage two). Change gen\_agent\_server from inside fio; anything it lacks goes to package C as an issue.

**Done when.** From an ordinary session using fio’s tools, a Claude task and a Codex review of its result both run through the local node. The node is restarted in the middle of a job, the named agents come back with their conversations, and the cut-off job shows as lost.

**Report back.** Every place gen\_agent\_server had to be worked around, as a list for C.

## Brief C: upstream in gen\_agent\_server

**Goal.** The general-purpose pieces fio needs, added where every multi-agent host can use them.

**Build.**

1. Scoped runner access (the repository’s issue 153): more than one restricted principal, each reaching only the agents and jobs it is scoped to. Today every holder of the runner token is the same subject.
2. Job lineage: `parent_job` and `root_job` on a job, with depth and fan-out limits for delegation. The layering note already places this in the server core.
3. Labels on agents: a small map of plain strings, stored and returned with the agent and usable as a filter in `agent_list`. fio uses it for kind and parent.
4. Anything from package B’s workaround list that passes the layering test.

**Read first.** `docs/LAYERING.md`, the “Admin and runner tokens” and “Tasks” sections of `README.md`, `lib/gen_agent_server/manager.ex`, `lib/gen_agent_server/jobs.ex`, and `test/runner_access_test.exs`.

**Do not.** Add anything that encodes fio’s choices, such as owners or the three agent kinds by name. Break the existing admin and runner behaviour; scoped access is an addition.

**Done when.** The three items are released, the README documents them, and package B has swapped its stand-ins for them.

**Report back.** The released version, and any request that failed the layering test and why.

## Brief D: plugin

**Goal.** An ordinary Claude Code or Codex session becomes fio’s leader by installing one plugin.

**Build.**

1. `mix fio.init`, which installs a fio plugin for Claude Code and for Codex, pointed at a node’s address with a token. Support a dry run. Model it on `mix gen_agent_server.init`.
2. One skill that teaches the leader role: what the node is, the three kinds of agent, when to do work itself and when to delegate, how to follow a job, and to report what it started.
3. A short check command that confirms the session can reach the node and lists what it can call.
4. Notes on running the leader against a local node, and what changes when the node is remote.

**Read first.** In gen\_agent\_server: `lib/mix/tasks/gen_agent_server.init.ex`, the `plugin` folder, `test/plugin_test.exs` and `test/init_test.exs`, and the “Claude Code and Codex plugins” section of `README.md`.

**Do not.** Put behaviour in the plugin that belongs in a tool. The plugin teaches and connects; fio does the work.

**Done when.** A fresh session with the plugin lists fio’s agents and runs a task through fio with no other instruction.

**Report back.** What the skill had to explain that the tools should have made obvious.

## Brief E: screen shell (optional)

**Goal.** The frame the stage-two screens drop into.

**Build.**

1. Layout and navigation for desktop and phone, from design C on the mockups canvas: navigation on the left, the main pane, and a side pane. On the phone, a bottom bar.
2. Light and dark themes with daisyUI.
3. Shared components for the things every screen draws: a provider chip, a kind chip, a status dot, a needs-you card, a list row, a time stamp.
4. The Everything and Needs-you screens on fake data, behind the same PubSub subscriptions the real facilities will publish to.

**Read first.** The [mockups canvas](mockups/README.md), designs C and E. In custode: `lib/custode_web/components.ex`, `lib/custode_web/layouts.ex`, `guides/ui-hierarchy.md` and `design/ui`.

**Do not.** Add a Node build step. Call a facility that does not exist yet; fake the data behind the same function names the design gives.

**Done when.** Both screens work at phone width, and a fake event pushed on PubSub appears without a reload.

**Report back.** Which components came from custode, and which mockup details were awkward in LiveView.
