#!/usr/bin/env bash
# Install fio's worker on a Sprite as the `fio-worker` service, pointed at the capo.
#
#   FIO_URL=https://capo.example FIO_TOKEN=... scripts/deploy-worker.sh SPRITE_NAME
#
# Needs the sprite CLI, signed in, and a Sprite prepared with scripts/provision-worker.sh.
set -euo pipefail

sprite_name=${1:?usage: scripts/deploy-worker.sh SPRITE_NAME}
: "${FIO_URL:?set FIO_URL to the capo's URL}"
cd "$(dirname "$0")/.."

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git rev-parse HEAD > "$tmp/fio.commit"
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$tmp/worker.tgz" src skills scripts package.json package-lock.json -C "$tmp" fio.commit

sprite exec -s "$sprite_name" --no-stdin \
  --file "$tmp/worker.tgz:/home/sprite/worker.tgz" \
  --file "scripts/install-worker.sh:/home/sprite/install-worker.sh" \
  -- env FIO_URL="$FIO_URL" FIO_TOKEN="${FIO_TOKEN:-}" FIO_WORKER_JOBS="${FIO_WORKER_JOBS:-2}" \
  bash /home/sprite/install-worker.sh
