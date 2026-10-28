# Research

Design for joshrotenberg/fio#72: research as a kind of work, with one document per question
that can be read, searched, and revised. This is the first step the issue asks for. It covers
the document model and revision format, where the Markdown mirror lives, and what a research
job may do on its own versus with approval, then splits the work into slices of one pull
request each. Slices 1 (documents), 2 (the job), and 3 (Home) are implemented; the rest is not yet.

## What existed at the design pass

- `records` (`src/server/records.ts`) has a `research` kind. `write_note` with
  `kind: "research"` adds a record, indexes it for full-text search, and writes
  `data/outputs/notes/<slug>-<id8>.md`. A record has no status, no history, and its file name
  changes when its title does.
- `search_records` and the pre-turn retrieval (`memoryFor`, now in
  `src/server/routes/chat.ts`) already find research records.
- A `subagent` job does LLM-only work and returns the standard report; `claude-code` and
  `codex` jobs run in a worktree of a repo. A finished job becomes a `job_report` record.
- README.md says the research profile is mid; `PROFILES` in `src/server/profiles.ts` has no
  `research` entry, so research jobs get mid at medium through `default`.
- Home (`src/client/components/Home.tsx`) shows job attention items under Needs you and
  finished jobs under Lately.

## Document model

A research document is one question with a stable name, a status, and a list of revisions.

| Field           |                                                                       |
| --------------- | --------------------------------------------------------------------- |
| `name`          | slug, unique, set once (`sprite-otp-wake`); the file name and the key |
| `question`      | the question as asked                                                 |
| `project`       | `owner/name` or a topic, like records and jobs                        |
| `status`        | `open`, `answered`, `superseded`                                      |
| `superseded_by` | name of the document that replaces it, when superseded                |
| `links`         | issues and PRs, as `owner/name#N`                                     |
| `record_id`     | the `research` record holding the current revision's text             |
| `created_at`    | ms                                                                    |
| `updated_at`    | ms                                                                    |

Storage: two tables beside `records`, in a `ResearchStore` (`src/server/research.ts`) that
takes the database and the `RecordStore`:
- `research`: the fields above.
- `research_revisions`: `research_name`, `n` (1, 2, ...), `prompt` (the question or the
  follow-up that produced it), `text` (Markdown), `job_id` (empty when the capo wrote it in
  the chat), `created_at`.

Only the current revision lives in `records`, so search and pre-turn retrieval see one entry
per question instead of every draft. Earlier revisions stay in `research_revisions` and in
the mirror.

Statuses:
- `open`: asked, no revision yet, or reopened by the person.
- `answered`: has at least one revision and nobody has reopened it. A new revision sets it.
- `superseded`: replaced by another document; kept, linked forward, left out of the open list.

Whether a job is running on a document comes from the jobs table, not the status.

Links: the job's `artifacts.prs`, plus the issue and PR references that `src/server/changes.ts`
already recognizes in the revision text. The person or the capo can add more.

## Revision format

Every revision is Markdown with the same sections, in this order:

```markdown
## Answer

## Evidence

## Recommendation

## Open questions

## Sources
```

Answer comes first and stands alone. Evidence holds what was read, run, or measured, with
commands and numbers. Open questions are what the next follow-up would pick up. Sources are
links and file paths. A section with nothing to say is left out rather than padded.

A follow-up ("what would it cost at five nodes") runs with the current revision and its
question in the prompt, and its result replaces the whole document as revision n + 1. Diffs
between revisions come from the stored texts; nothing stores patches.

## The research job

`research` is an action, not a new worker kind. It runs on kinds workers already have:

| Mode        | Kind                           | When                                     |
| ----------- | ------------------------------ | ---------------------------------------- |
| `write-up`  | `subagent`                     | thinking and writing from what fio knows |
| `read`      | `agent` (claude-code or codex) | reading a repo's code or docs; no edits  |
| `prototype` | `agent`, in the job's worktree | trying something in a scratch checkout   |

Input: `research` (the document's name), `question` or `follow_up`, `mode`, `repo` for the
agent modes, and optional `budget` (`minutes`, `tokens`) and `sprites` (may it create
throwaway Sprites). The profile is a new `research` entry in `PROFILES`, mid at medium, which
the input can override like any job.

Result: the standard report, plus an optional `document` field on `JobResult` holding the
revision's Markdown. The field is optional with no default change to other kinds, so existing
workers stay compatible. A `subagent` job returns it in its JSON. An agent job writes
`RESEARCH.md` at the worktree root and the worker reads it into `document` before finishing,
preferring a new or changed file over the report's `document` field. An unchanged or blank
file is ignored, and nonblank report text is the fallback. The write-up never depends on
parsing a transcript. When a research job finishes with a
`document`, the capo appends the revision; without one, the job report is kept as usual and
the document is unchanged.

As built (`src/server/agents/research.ts`, `start_research` in `src/server/tools/research.ts`):
- The tool takes `name`, `question`, `follow_up`, `mode`, `repo`, `project`, `harness`,
  `budget`, `sprites`, and `profile`. A name alone runs the document's question again, for a
  document whose first job failed or whose answer needs checking.
- A new question creates the document as `open` when the job is queued (on Confirm for a
  card). A second job on a document while one is queued or running is refused.
- The default budget is 30 minutes and 500000 tokens. The worker stops a job at its minutes;
  the tokens are stated in the prompt and not metered, since the agent harnesses do not
  expose a hard token cap.
- The subagent asks the model for a report with `document` required. An agent's
  `RESEARCH.md` is left out of the report's changed files, since its text is in `document`.
- The job's PRs (`artifacts.prs`) join the document's links with the revision.

## What a research job may do

| On its own                                             | Proposed and confirmed first                  |
| ------------------------------------------------------ | --------------------------------------------- |
| start a `write-up` or `read` job                       | a `prototype` job                             |
| read repos, records, and the web where the harness can | creating Sprites or other paid infrastructure |
| run commands and checks in its own job worktree        | a budget above the default                    |
| write a revision and update the mirror                 | any GitHub write: issue, comment, branch, PR  |
| set status `answered` on a new revision                | promotion into a repo (below)                 |

The restriction on committing, pushing, and opening PRs is an instruction in the research
prompt, not a permission boundary. Agent harnesses also receive general work-style rules
about code changes; prototype edits must follow the research prompt's scratch-work rules.
A job stopped at its minutes limit does not publish a partial revision from `RESEARCH.md`.

Reads stay free, matching the rest of fio. A research job never pushes; a prototype worth
keeping becomes an issue or an `implement` job through the usual proposals. The confirmation
for a prototype or Sprites goes through `actions` like a GitHub write: the tool records a
proposal, the card shows the mode, repo, budget, and whether it may create Sprites, and the
job is queued on Confirm. A job with `sprites: true` sets `needs.isolation`, so it only runs
on a Sprite worker. Creating and tearing down throwaway Sprites is its own slice; until it
lands, `sprites: true` is refused.

## Markdown mirror

Each document is mirrored under the data dir, beside the notes:

```
data/outputs/research/<name>.md            current revision, with a header
data/outputs/research/<name>/<n>.md        every revision, as written
```

The header carries the question, status, project, links, and a revision list (number, date,
prompt, job id). The name is stable, so the path is too. Outputs already lists and serves
these files.

A notes repo (git keeping the history) is left for later: every push there would be a GitHub
write, so it would need either a confirmation per revision or a standing approval for that
one repo, which fio does not have today. The database keeps the revisions in the meantime.

## Where research shows up

- **Chat.** `start_research` (question or follow-up on a name, mode, repo), `get_research`,
  `list_research`, `set_research_status`. `write_note` with `kind: "research"` creates a
  document, or adds a revision when the name exists, so research written in the chat lands in
  the same place.
- **Home.** A Research section: open questions first, then recent answers, with a search box
  over the records index limited to `research`. A document opens to the current revision,
  its links, the revision list, and a follow-up box that starts a job. Research jobs keep
  showing under Needs you when they ask something and under Lately when they finish.
  As built (`src/client/components/Research.tsx`): the follow-up box offers a write-up or a
  read in one of the repos and posts to `POST /api/research/:name/follow-up`, which starts
  what `start_research` starts at once and refuses a prototype or a bigger budget with the
  reason, so those are asked for in the chat and confirmed on a card. An empty box runs the
  question again. Superseded documents show only in a search.
- **API.** `GET /api/research` (status and search filters) and `GET /api/research/:name`
  with revisions and the queued or running job, and `POST /api/research/:name/follow-up`.
- **Tags.** joshrotenberg/fio#73 covers tags on everything. Documents keep using the record's
  `tags` field, so tagging research needs nothing extra when that lands.

## Promotion

A finding worth keeping as a rule moves to where it will be read:
- **Into a repo** (README.md, AGENTS.md, or docs; not CLAUDE.md, which workers never see):
  `promote_research` proposes an agent job that opens a PR with the change, quoting the
  document. It goes through the normal confirmation and review loop.
- **Into every turn:** a pinned record, always included in the capo's prompt beside the
  search results. Pins cost context on every turn, so they need a cap and a place to see them;
  this is the part most open to change.

Promoting marks nothing superseded; the document links to the PR.

## Slices

Each is one pull request, in order:
1. **Documents** (done, joshrotenberg/fio#114). `ResearchStore`, the two tables, statuses, revisions, the mirror,
   migration of existing `research` records into documents with one revision each, the chat
   tools, the `write_note` change, and the API. Tests with the in-memory database.
2. **The job** (done). `start_research`, the `research` profile, the `document` field on
   `JobResult`, `RESEARCH.md` handling in the agent kinds, the revision on finish, proposals
   for `prototype` and budgets, and docs/worker-protocol.md.
3. **Home** (done). The Research section, the document view, and the follow-up box.
4. **Entry points.** A "look into this" action on issues in the repos dashboard, and the self
   review proposing questions as research proposals.
5. **Promotion.** `promote_research` into a repo, then pinned records.
6. **Later.** Throwaway Sprites for prototypes, a notes repo mirror, and indexing Claude Code
   session transcripts and spike folders (`~/Code/scratch/sprite-otp-spike`) as documents,
   which is its own issue.
