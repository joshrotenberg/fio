#!/usr/bin/env bash
# Build fio and install it on a Sprite as the `fio` service.
#
#   scripts/deploy.sh SPRITE_NAME
#
# Needs the sprite CLI, signed in. FIO_REPOS, FIO_CAPO_PROVIDER, FIO_WATCH_MINUTES,
# FIO_SPRITE_WORKERS, FIO_SUMMARIZE_EVERY, FIO_CONTEXT_BUDGET and FIO_DEPLOY_SPRITE pass through
# to the service. With
# FIO_PUSH_GH_TOKEN=1, this machine's `gh auth token` is placed in ~/data/github.token on the
# Sprite (the dashboard and the watch loop need one). The app token comes back to ./fio.token.
# The build carries build.json: the commit, when it was packed, and FIO_DEPLOY_PR when a merge
# queued the deploy, so the running capo can say what it is.
set -euo pipefail

sprite_name=${1:?usage: scripts/deploy.sh SPRITE_NAME}
cd "$(dirname "$0")/.."

npm run build
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
build=()
if commit=$(git rev-parse HEAD 2>/dev/null); then
  pr=null
  [[ "${FIO_DEPLOY_PR:-}" =~ ^[0-9]+$ ]] && pr=$FIO_DEPLOY_PR
  printf '{"commit":"%s","deployed_at":%s,"pr":%s}\n' "$commit" "$(($(date +%s) * 1000))" "$pr" >"$tmp/build.json"
  build=(-C "$tmp" build.json)
fi
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$tmp/app.tgz" dist src skills docs scripts package.json package-lock.json ${build[@]+"${build[@]}"}

files=(--file "$tmp/app.tgz:/home/sprite/app.tgz" --file "scripts/install.sh:/home/sprite/install.sh")
if [ "${FIO_PUSH_GH_TOKEN:-}" = "1" ]; then
  gh auth token >"$tmp/github.token"
  chmod 600 "$tmp/github.token"
  files+=(--file "$tmp/github.token:/home/sprite/github.token.new")
fi

sprite exec -s "$sprite_name" --no-stdin "${files[@]}" \
  -- env FIO_REPOS="${FIO_REPOS:-}" FIO_CAPO_PROVIDER="${FIO_CAPO_PROVIDER:-}" \
  FIO_WATCH_MINUTES="${FIO_WATCH_MINUTES:-}" FIO_SPRITE_WORKERS="${FIO_SPRITE_WORKERS:-}" \
  FIO_SUMMARIZE_EVERY="${FIO_SUMMARIZE_EVERY:-}" FIO_CONTEXT_BUDGET="${FIO_CONTEXT_BUDGET:-}" \
  FIO_DEPLOY_SPRITE="${FIO_DEPLOY_SPRITE:-}" \
  bash /home/sprite/install.sh

# The app token, for the bb tasks (TARGET=sprite) and for a worker pointed at this capo.
sprite exec -s "$sprite_name" --no-stdin -- cat /home/sprite/data/fio.token >fio.token
chmod 600 fio.token
echo "deploy: app token saved to ./fio.token"
