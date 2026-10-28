# Deploy to a Sprite

The capo can also run on a [Sprite](https://docs.fly.io/sprites) as the `fio` service, from the
same code; the Mac is then a worker that connects out to it.

```sh
sprite create fio --skip-console
FIO_PUSH_GH_TOKEN=1 scripts/deploy.sh fio      # or: TARGET=sprite bb deploy
sprite config update -s fio --url-auth public  # the app's own token protects the API
```

`deploy.sh` builds, uploads, and runs `scripts/install.sh` on the Sprite, which installs
production dependencies, stops the service, backs up `~/data/fio.db` (the ten newest backups
are kept), places `github.token` when `FIO_PUSH_GH_TOKEN=1` passed this machine's `gh auth
token`, creates `fio.token` on the first install, swaps in the new version, restarts, and rolls
back if `/api/status` does not answer within 30 seconds. The app token is copied back to
`./fio.token` for the bb tasks (`TARGET=sprite`) and for workers. `FIO_WATCH_MINUTES`,
`FIO_SPRITE_WORKERS`, `FIO_SUMMARIZE_EVERY`, `FIO_CONTEXT_BUDGET` and `FIO_DEPLOY_SPRITE` pass
through to the service.

Deploy once merges settle: with `FIO_DEPLOY_SPRITE` set to the capo's own Sprite, each watch
tick compares the default branch of fio's repo (`FIO_SELF_REPO`, default `joshrotenberg/fio`)
with the deployed commit. When main is ahead, no merge landed in the last
`FIO_DEPLOY_SETTLE_MINUTES` (default 10), and no deploy is queued or running, it queues one
`deploy` job of the default branch. A merge from the watch loop or the chat restarts the window;
a merge made on GitHub counts by its commit time, so it ships within one window plus one tick.
A head whose deploy already ran is not queued again until main moves. A worker with the `sprite`
CLI (declared as the `sprite` credential) runs it in a fresh worktree of the default branch:
`npm ci`, then `scripts/deploy.sh` with the capo's own settings, so the new version keeps them.
The job report lists the pull requests it shipped. A deploy workflow on push to main waits for
Actions minutes.

Open `https://<url>/?k=<token>` once on the phone to sign in, then add it to the home screen.
For the capo's own model calls on the Sprite, sign `claude` in once: `sprite console -s fio`,
then `claude` and `/login`; or put an Anthropic key in `~/data/anthropic.key`. A worker on the
Mac points at it with `FIO_URL=https://<url> FIO_TOKEN=<token> npm run worker`.
