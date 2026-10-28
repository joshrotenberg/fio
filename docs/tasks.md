# Tasks

Common operations are [babashka](https://babashka.org) tasks in `bb.edn`; `bb tasks` lists
them. `TARGET=local` (the default) talks to `http://localhost:8080` with the token in
`data/fio.token`; `TARGET=sprite` talks to the Sprite named by `SPRITE` (default `fio`) with
the token in `./fio.token`. `FIO_URL` overrides the base URL.

```sh
bb start                 # build and serve locally
bb status                # capo, providers, GitHub login, message count
bb repos                 # the repos dashboard; `bb repos refresh` skips the cache
bb messages 30           # the last 30 messages
bb chat "what is open in parole?"
bb worker                # a worker on this machine
bb jobs                  # the queue and the workers
bb enqueue shell joshrotenberg/fio '{"command":"npm test"}'
bb health                # one line per check on whether fio is working; exits 1 on a failure
bb snapshot              # consistent copy of the database into snapshots/
TARGET=sprite bb deploy  # build, upload, install with backup and rollback
TARGET=sprite bb logs 200
```
