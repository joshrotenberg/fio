# Architecture

fio is one conversation, status panels beside it, and a broker that turns the conversation
and repo state into jobs for workers.
- **Capo** (`src/server`): a Hono server on Node with one SQLite database. It runs the chat
  loop over a provider interface (`providers/types.ts`; Anthropic SDK or `claude -p` as the
  transport), with read-only GitHub tools, job, watch, and health tools, and write tools that
  only propose (GitHub, the repo list, cancelling and retrying jobs). It
  holds the queue (`jobs.ts`), the watch loop (`watch.ts`, rules in `decide.ts`), proposals
  awaiting confirmation (`actions.ts`), and the repos dashboard (`github.ts`).
- **Workers** (`src/worker`): processes on a machine with `gh`, `claude` and `codex`, their own
  clones under a work dir with a worktree per job, and the toolchains the repos need (detected
  from repo files, installed through mise when missing). They long-poll the capo for jobs and run kinds: `shell`, `claude-code`, `codex`,
  `subagent`. Agent kinds run hermetically (allowlisted environment, no user settings) with
  the rules in `skills/` prepended, and end in the same report: done, next, blockers,
  decisions, snippet, attention.
- **Watch loop**: every few minutes repo state becomes candidates (conflicts, failing checks,
  checks by a job when there is no CI, reviews by the other harness, address review, ready and
  merge as direct GitHub calls, implement issue). `decide` says
  act, ask, or skip with a reason; acts queue one job per repo, asks become proposals in the
  Watch panel, skips are noted. Harness choice is round robin by jobs this month.
- **Client** (`src/client`): a React PWA. The chat is iMessage-style with streaming; panels
  show environment, context, repos, watch, and jobs, as a column on wide screens and a sheet
  on phones.
- **Writes**: a tool proposes, the person confirms in the chat, then the capo writes to
  GitHub and notes the result in the conversation. Nothing writes without a confirmation row:
  the action moves to `confirmed` before the write runs (`writes.ts`), so it runs once.
- **Runs**: locally on the Mac today (`npm start`, `npm run worker`); a Sprite later with the
  same code. fio manages its own repo, so its backlog goes through the same loop.
- **Repo profiles**: one per repo (`repoprofile.ts`), seeded and updated from job reports by
  a cheap-tier learner (`agents/profile.ts`), with hot files counted from PR files and
  conflict resolutions. Agent jobs get it ahead of their task at claim; capo turns get the
  profile of each repo the message names; `get_repo_profile` reads it. Hand-written lines are
  kept over learned ones, and every change is a revision.
- **Research**: one document per question with revisions (`research.ts`), the current one in
  the records index, mirrored as Markdown under `data/outputs/research`. Research jobs
  (`agents/research.ts`) run on the subagent and agent kinds and add their write-up as the next
  revision; see [research.md](research.md).
