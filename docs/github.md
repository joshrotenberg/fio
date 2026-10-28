# GitHub

What the capo reads from GitHub and the writes it proposes from the chat.
- GitHub writes from the chat: file an issue, comment, add or remove labels, close an issue,
  open a pull request, merge one. Each tool call only records a proposal and shows a card;
  Confirm runs the write and notes the result in the conversation, Dismiss records the
  decline. A merge proposal pins the head it was made against, so GitHub refuses it if the
  branch moved. Merges read the PR's mergeability fresh first, in the chat and in the watch
  loop: a PR that conflicts or that GitHub has not computed yet never reaches the merge call.
  In the watch loop a conflict queues `resolve_conflicts` instead of counting as a failed
  attempt, a moved head retires the merge proposal, and the GitHub status and message of a
  failed attempt show on the Watch card and in `list_work`.
- Stale Needs you items retire on their own. Every watch tick, and a dashboard read at most
  once a minute, looks up the issues and PRs behind open job questions, writes waiting for
  confirmation, and failed writes in one GraphQL query. A question whose target closed gets
  the answer `(closed)` or `(closed: merged)`; a waiting merge, mark ready, or close on a
  closed target is dismissed, while a comment or label stays; a failed write is dismissed.
  The server log names what each sweep retired, and the health line shows "N retired".
- The dashboard's actions from the chat: confirm or dismiss a pending card by id ("yes, file
  it"; a card is never confirmed in the reply that proposed it), answer a job's attention item,
  cancel or retry a job (both behind a card; a retry may move to the other harness or another
  profile), run the watch loop or show its plan, and read `health` (the capo-side checks of
  `bb health`), the workers, a job's event stream, and jobs and tokens by harness and model
  for a month.
- Deeper GitHub reads from the chat: a PR's diff (whole or one file, capped), its reviews and
  line comments beside fio's own verdicts per head, check runs and statuses on a ref beside
  fio's own check results with the failing output, a file or directory at a ref, code search,
  issue and PR conversation comments, closed issues and text search in `list_issues`, and
  commits, releases, and tags.
- The repo list from the chat: `add_repo` and `remove_repo` propose a card the same way, and
  the change lands in the `repos` table on confirm. `FIO_REPOS` seeds the table the first time
  the database is created; after that the table is the list. A worker reads the list when it
  starts, so a running worker picks up an added repo on its next restart.
