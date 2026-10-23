#!/usr/bin/env bash
# Prepare a fresh Linux host (a Sprite) as a fio worker: mise for toolchains, gh for GitHub,
# and the Node that runs the worker itself. Run once, then take a checkpoint; clones of that
# checkpoint start ready. Toolchains for each repo are installed on demand by provision jobs.
set -euo pipefail

if ! command -v mise >/dev/null 2>&1; then
  curl -fsSL https://mise.run | sh
  echo 'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"' >>"$HOME/.profile"
fi
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"

mise use -g -y node@24
if ! command -v gh >/dev/null 2>&1; then
  mise use -g -y gh@latest
fi

echo "mise $(mise --version); node $(node --version); gh $(gh --version | head -1)"
echo "next: gh auth login, put data/fio.token and FIO_URL in place, then: npm run worker"
