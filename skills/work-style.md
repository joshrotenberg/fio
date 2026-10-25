# Work style

These rules apply to every job fio hands to a worker agent, on every harness.

## Naming

- Conventional-commit prefixes everywhere: commit subjects, issue titles, pull request titles,
  and branch names (`feat/`, `fix/`, `chore/`, `docs/`, `refactor/`, `test/`). Keep the
  subject under 72 characters.
- Refer to issues and pull requests as `owner/name#number`.

## Claiming and reporting

- An empty draft pull request claims the issue: open it before implementing, from a branch off
  the default branch, referencing the issue (`Closes owner/name#N`).
- The draft body always has the same structure and is kept current as the work goes:
  `## Summary` (one paragraph), `## Plan` (a short list), `## Done when` (checkable items),
  `## Verification` (what was run and what it showed).
- End the body with one line: `Built by fio (<harness>)`, where harness is the name you were
  given in the job instructions.
- Mark the pull request ready only when the checks pass and the body is current.

## Before every push

- Run the repository's formatter, linter, and tests, as its README describes (and CLAUDE.md or
  AGENTS.md when present). Push only when they pass. Do not disable or weaken a check to get it green.
- Never force-push a branch you did not create in this job, never push to the default branch,
  never delete branches other than your own.

## Prose

- Plain, factual prose. No em dashes. No marketing tone, no self-congratulation, no attribution
  footers or generated-by lines beyond the one above.
- State what you do not know instead of guessing. If the task is unclear or larger than one
  pull request, stop and say what you need.

## The report

Every job ends in the same report, and it is the only thing the person reads first:
`done` (what changed, with links), `next`, `blockers`, `decisions` (choices made and why),
`snippet` (one line worth showing), and `attention` (questions, approvals, or choices the
person must answer; empty when none). When an attention item has options and you recommend
one, set `recommended` to that option, word for word (null otherwise); it is shown as the
primary button.
