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
- **Phone**: the chat fills the screen; panels open as a sheet.
- **Tablet and desktop**: the chat beside a column of panels, like the Claude Code desktop
  sidebar.

Layouts respond to width, not device type.

## Table stakes

- A chat with an LLM that streams replies.
- Reading GitHub: issues, pull requests, checks.
- Installable as a PWA.

## Differentiators

|                                 | What it means                                                                                                                                                                                                                     | Why it might matter                                                                                                                            | How we'd know                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **One conversation**            | There is exactly one thread. It is persisted on the server, continues across devices, and is summarized rather than restarted when it grows long.                                                                                  | Multiple chats scatter context. A person has one working memory; the agent should too.                                                        | The author never wants a "new chat" button; old context is useful rather than noise.              |
| **Status panels, not chats**    | Beside the chat: environment, context usage, connectors, outputs, changes (PRs and commits with status), running subagents, and a dashboard of the managed repos. Panels show state; they are not places to talk.                 | Dashboards answer "where do things stand" faster than asking. The Claude Code desktop sidebar is the model.                                    | The author opens panels to check status instead of asking the agent.                              |
| **Multi-provider subagents**    | The capo (main agent) runs on one provider. Subagents run on any provider and switch by task, cost, latency, or availability. One interface covers structured output, streaming, and tool use.                                       | No single vendor is best at everything, cheapest for everything, or always up. Switching has to be a property of the design, not a later port. | Subagent runs show up on more than one provider; a provider outage degrades rather than stops. |
| **Development-focused**         | The core job is developing and managing a handful of repos: triage issues, open and review PRs, run checks, research ideas, keep notes. Read operations are free; write operations ask first.                                      | General assistants are broad and shallow about code work. A narrow agent can know the repos.                                                   | Most of the conversation is about the repos; write operations are confirmed and rarely wrong.    |

## Principles

- **One conversation.** No chat list, no "new chat". Context is managed, not discarded.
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
