#!/usr/bin/env bash
# Runs on the Sprite. Installs /home/sprite/app.tgz as the `fio` service, backing up the
# database first and rolling back if the new version does not answer.
#
# Secrets live in /home/sprite/data and are never in the tarball:
#   fio.token      the app's own key (created here on first install)
#   github.token   a GitHub token with repo scope
#   anthropic.key  an Anthropic API key (optional; without it the capo uses `claude -p`)
set -euo pipefail

home=/home/sprite
app=$home/app
data=$home/data
repos=${FIO_REPOS:-}
capo=${FIO_CAPO_PROVIDER:-}
watch=${FIO_WATCH_MINUTES:-}
sprites=${FIO_SPRITE_WORKERS:-}
summarize=${FIO_SUMMARIZE_EVERY:-}
budget=${FIO_CONTEXT_BUDGET:-}
deploy=${FIO_DEPLOY_SPRITE:-}

log() { echo "install: $*"; }

mkdir -p "$data/backups"
rm -rf "$home/app.new"
mkdir "$home/app.new"
tar -xzf "$home/app.tgz" -C "$home/app.new"
rm -f "$home/app.tgz"
(cd "$home/app.new" && npm ci --omit=dev --no-audit --no-fund --loglevel=error --update-notifier=false)

sprite-env services stop fio >/dev/null 2>&1 || true

if [ -f "$data/fio.db" ]; then
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir "$data/backups/$stamp"
  cp "$data"/fio.db* "$data/backups/$stamp/"
  # Keep the ten newest backups. Stamps sort by time.
  find "$data/backups" -mindepth 1 -maxdepth 1 -type d | sort -r | tail -n +11 | xargs -r rm -rf
  log "backed up database to backups/$stamp"
fi

if [ -f "$home/github.token.new" ]; then
  mv "$home/github.token.new" "$data/github.token"
  chmod 600 "$data/github.token"
  log "placed github.token"
fi

if [ ! -f "$data/fio.token" ]; then
  openssl rand -hex 16 >"$data/fio.token"
  chmod 600 "$data/fio.token"
  log "created a new token in $data/fio.token"
fi

env_list="PATH=$home/.local/bin:/.sprite/bin:/usr/local/bin:/usr/bin:/bin,FIO_DATA=$data,NODE_NO_WARNINGS=1"
[ -n "$repos" ] && env_list="$env_list,FIO_REPOS=$repos"
[ -n "$capo" ] && env_list="$env_list,FIO_CAPO_PROVIDER=$capo"
[ -n "$watch" ] && env_list="$env_list,FIO_WATCH_MINUTES=$watch"
[ -n "$sprites" ] && env_list="$env_list,FIO_SPRITE_WORKERS=$sprites"
[ -n "$summarize" ] && env_list="$env_list,FIO_SUMMARIZE_EVERY=$summarize"
[ -n "$budget" ] && env_list="$env_list,FIO_CONTEXT_BUDGET=$budget"
[ -n "$deploy" ] && env_list="$env_list,FIO_DEPLOY_SPRITE=$deploy"

start_service() {
  sprite-env services delete fio >/dev/null 2>&1 || true
  sprite-env services create fio \
    --cmd /.sprite/bin/node --args "$app/src/server/main.ts" --dir "$app" \
    --env "$env_list" \
    --http-port 8080 --no-stream >/dev/null
}

healthy() {
  local token
  token=$(cat "$data/fio.token")
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null -H "Authorization: Bearer $token" http://localhost:8080/api/status; then
      return 0
    fi
    sleep 1
  done
  return 1
}

rm -rf "$home/app.old"
if [ -d "$app" ]; then mv "$app" "$home/app.old"; fi
mv "$home/app.new" "$app"
start_service

if healthy; then
  log "fio is up"
  curl -fsS -H "Authorization: Bearer $(cat "$data/fio.token")" http://localhost:8080/api/status
  echo
else
  log "new version did not answer; rolling back"
  if [ -d "$home/app.old" ]; then
    rm -rf "$app"
    mv "$home/app.old" "$app"
    start_service
  fi
  exit 1
fi
