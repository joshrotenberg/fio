# Records and memory

Everything fio keeps is one table with a full-text index: notes it writes (`write_note`, also
saved as Markdown under `data/outputs/notes`), the current revision of each research document,
every job's report, the conversation's messages, and summaries. The capo searches it as a tool,
and before each turn the person's message is searched so related records land in the prompt.
Each turn the capo sees the newest `FIO_CONTEXT_BUDGET` estimated tokens of the conversation
(default 60000); the Context panel and the health line show the conversation's size against it.
When the conversation outgrows the budget, a summary of the earlier part is kept as a record and
shown to the capo; it is refreshed after every `FIO_SUMMARIZE_EVERY` (default 20) newly dropped
messages. The Records panel has a search box; `bb search <words>` and `bb notes`
do the same.

Each managed repo has a profile (`src/server/repoprofile.ts`): Markdown with the sections
Commands, Conventions, Hot files, Gotchas, and Toolchain, kept to about 60 lines. The first
time a job, a turn, or a read needs one, a cheap-tier pass (the `repo_profile` profile) seeds
it from the repo's settings, README, CLAUDE.md or AGENTS.md, manifests, CI workflows, and the
last 20 merged PRs. After a job finishes, another pass reads the report's decisions, blockers,
and attention and adds what a later job would need; each gotcha names the job it came from.
Hot files are counted from data: the files in the PRs the dashboard saw over 60 days and in
PRs that needed a conflict resolution, recounted at most every six hours. Every change is a
revision with its source and job id. A write through `PUT /api/profiles/:owner/:name` with
the default source `hand` marks its new lines as the person's; learned changes and lane rolls
never drop them. A claude-code or codex job gets its repo's profile ahead of its task when a
worker claims it, after the `skills/` rules. The capo's prompt has the profile of each managed
repo the message names, and `get_repo_profile` reads any of them with recent revisions.
`GET /api/profiles` lists them, `GET /api/profiles/:owner/:name` returns one with its
revisions, and the current text is a `profile` record for search. The learning queue is in
memory, so passes queued when the server stops are not run; a missing seed is queued again on
the next use.

Research is one document per question ([docs/research.md](docs/research.md)): a stable name,
a status (`open`, `answered`, `superseded`), links to issues and PRs, and a revision history.
`write_note` with `kind: "research"` creates a document, or adds a revision when the name
exists; the title is the question. Only the current revision is in the records index, so
search and retrieval see one entry per question. Issue and PR references in a revision join
its links. `list_research`, `get_research`, `set_research_status`, and `link_research` are
the capo's tools; `GET /api/research` (with `status`, `project`, and `q`) and
`GET /api/research/:name` (with every revision) serve the same. Each document is mirrored as
`data/outputs/research/<name>.md` (a header with the question, status, links, and revision
list, then the current text) and `data/outputs/research/<name>/<n>.md` per revision. Research
records written before documents existed become documents with one revision each on startup.

`start_research` runs a research job: a new question, a `follow_up` on a document by name, or
a name alone to run its question again. Mode `write-up` runs on a subagent, `read` and
`prototype` on claude-code or codex in a worktree of `repo`; the profile is `research` (mid at
medium) unless the input overrides it. The job's write-up becomes the document's next
revision when it finishes, and its PRs join the links; a job that ends without one leaves the
document as it was. A write-up or a read within the default budget (30 minutes, 500000 tokens)
starts at once; a prototype or a bigger budget proposes a card and is queued on Confirm. The
worker stops a job at its budget's minutes; the token figure is given to the agent as a limit,
not metered. A research job never pushes, and `sprites: true` is refused until throwaway
Sprites exist.

Home has a Research section (and a Research filter): open questions first, then answered
ones, with a search box over the question and current text; superseded documents only show
up in a search. A document opens to its current revision, its links, and its revisions, any
of which can be read. Its follow-up box starts a write-up, or a read in one of the repos,
through `POST /api/research/:name/follow-up`; an empty box runs the question again. A
prototype or a bigger budget is refused there with the reason and asked for in the chat
instead. `GET /api/research/:name` includes the queued or running job on the document, and
the follow-up box gives way to it while it runs. Promotion is not built yet.

Tags share one vocabulary across records, conversation messages, jobs, watch work and proposals,
pending actions, and mirrored GitHub issues and PRs. Existing rows are indexed on startup once;
SQLite captures subsequent writes durably. Deterministic tags use namespaces: `repo:owner/name`,
`kind:research`, `harness:codex`, `tier:cheap`, `model:...`, `label:...`, `file:src/server/tags.ts`,
and `dir:src/server`. Workers collect changed paths before releasing a job's worktree. Manual
tags survive automatic updates. Record APIs expose canonical tags; the legacy `records.tags`
column retains tags supplied by the caller.

A background topic subagent processes one item at a time with the `tag_topics` cheap/low
profile. It sees the existing vocabulary, including aliases and descriptions, before adding
new topics. `FIO_TAG_MODEL` overrides the classifier model on the capo's provider. Providers
with a tier map use its cheap model; OpenAI-compatible and local endpoints otherwise use
their configured model, so set `FIO_TAG_MODEL` to select a cheaper classifier there. Calls
have a 30-second timeout and three persisted attempts with backoff. Failures leave writes
and chat available; `list_tags` reports pending work and errors, and `retry_tagging` retries
after a provider problem is fixed. A response for an older revision is discarded.

The home filter bar selects tags alongside repo and kind. An item chip opens its tag view:
canonical description, aliases, weighted neighbors, and stored items grouped by kind. Exact
queries require every selected tag. Expansion includes items up to three graph hops away,
ranked by direct tag matches, edge weight, and recency. Co-occurrence weights count distinct
shared items, and explicit relations such as `elixir` under `beam` add edges in both query
directions. The graph is computed from current assignments so updates, deletes, and merges
do not leave stale counts. GitHub mirrors retain items after they leave the dashboard.

The capo has `search_by_tags(tags, expand)`, `list_tags`, `tag_item`, `merge_tags`, `rename_tag`,
`describe_tag`, and `relate_tags`. Merges retain the old names as aliases; model suggestions
appear in `list_tags` and do not merge tags automatically. Retrieval before each chat turn
combines full-text results with graph results for tags or aliases mentioned in the message.
`GET /api/tags?tags=sprites,elixir&expand=1` returns the vocabulary, neighbors, ranked items,
and pending/error counts. The `tags` parameter also accepts a JSON array for names containing
commas. Item keys have the form `record:<id>`, `message:<id>`, `job:<id>`, `work:<id>`,
`action:<id>`, `issue:owner/name#N`, or `pr:owner/name#N`.

Outputs lists regular files under `data/outputs`, including Markdown saved by `write_note` and
the research mirror, with their relative path, size, update time, and download link. `GET
/api/outputs` returns `outputs` and `error`; each file has `path`, `bytes`, `updated_at`, and
`download_url`. Downloads use the app's existing authentication and cannot follow symlinks or
leave that directory. An absent directory is an empty list. The panel refreshes with the
dashboard.

Connectors reads `GET /api/status`. GitHub identity and scopes are cached for one minute;
`?refresh=1` refreshes them. Scopes are shown as not reported when GitHub omits the OAuth
scope header, including for fine-grained tokens. Provider `last_call_at`, `last_latency_ms`,
and `last_error` describe the latest completed call made by this process, including streams
and structured requests. A successful call clears its error. Observations reset on restart;
configuration alone does not indicate reachability, and no model calls are made to probe it.
