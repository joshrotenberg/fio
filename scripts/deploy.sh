#!/usr/bin/env bash
# Build fio and install it on a Sprite as the `fio` service.
#
#   scripts/deploy.sh SPRITE_NAME
#
# Needs the sprite CLI, signed in. FIO_REPOS and FIO_CAPO_PROVIDER pass through to the service.
set -euo pipefail

sprite_name=${1:?usage: scripts/deploy.sh SPRITE_NAME}
cd "$(dirname "$0")/.."

npm run build
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$tmp/app.tgz" dist src scripts package.json package-lock.json

sprite exec -s "$sprite_name" --no-stdin \
  --file "$tmp/app.tgz:/home/sprite/app.tgz" \
  --file "scripts/install.sh:/home/sprite/install.sh" \
  -- env FIO_REPOS="${FIO_REPOS:-}" FIO_CAPO_PROVIDER="${FIO_CAPO_PROVIDER:-}" \
  bash /home/sprite/install.sh
