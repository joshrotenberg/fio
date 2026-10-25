#!/usr/bin/env bash
# Runs on the Sprite. Installs /home/sprite/worker.tgz as the `fio-worker` service. The
# worker claims jobs from the capo at FIO_URL; its clones and caches live in ~/data/work.
set -euo pipefail

home=/home/sprite
app=$home/worker
data=$home/data
: "${FIO_URL:?FIO_URL}"

log() { echo "install-worker: $*"; }

mkdir -p "$data/work"
rm -rf "$home/worker.new"
mkdir "$home/worker.new"
tar -xzf "$home/worker.tgz" -C "$home/worker.new"
rm -f "$home/worker.tgz"
(cd "$home/worker.new" && npm ci --omit=dev --no-audit --no-fund --loglevel=error --update-notifier=false)

sprite-env services stop fio-worker >/dev/null 2>&1 || true
rm -rf "$home/worker.old"
if [ -d "$app" ]; then mv "$app" "$home/worker.old"; fi
mv "$home/worker.new" "$app"

path="$home/.local/bin:$home/.local/share/mise/shims:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
env_list="PATH=$path,FIO_URL=$FIO_URL,FIO_DATA=$data,FIO_WORK_DIR=$data/work,FIO_WORKER_JOBS=${FIO_WORKER_JOBS:-2},FIO_WORKER_PLACE=sprite,NODE_NO_WARNINGS=1"
[ -n "${FIO_TOKEN:-}" ] && env_list="$env_list,FIO_TOKEN=$FIO_TOKEN"

sprite-env services delete fio-worker >/dev/null 2>&1 || true
sprite-env services create fio-worker \
  --cmd /.sprite/bin/node --args "$app/src/worker/main.ts" --dir "$app" \
  --env "$env_list" --no-stream >/dev/null
log "fio-worker is installed and started; it polls $FIO_URL"
