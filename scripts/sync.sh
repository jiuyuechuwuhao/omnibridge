#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "[1/4] Running syntax & smoke tests..."
node --check omnibridge.mjs native.mjs test.mjs
node test.mjs

MSG="${1:-}"
if [[ -n "$MSG" ]]; then
  echo "[2/4] Committing local changes..."
  git add -A
  if ! git diff --cached --quiet; then
    git commit -m "$MSG"
  else
    echo "Nothing new to commit."
  fi
else
  echo "[2/4] No commit message provided; skipping auto-commit."
fi

echo "[3/4] Pushing to origin/main (HTTP/1.1)..."
export GIT_TERMINAL_PROMPT=0
strip_gh() { node -e "const s=process.argv[1]||''; console.log(s.split(',').map(x=>x.trim()).filter(x=>x&&x!=='github.com').join(','));" "$1"; }
export NO_PROXY="$(strip_gh "${NO_PROXY:-}")"
export no_proxy="$(strip_gh "${no_proxy:-}")"
GH_BIN="$(command -v gh || true)"
if [[ -n "$GH_BIN" ]] && "$GH_BIN" auth status >/dev/null 2>&1; then
  TOKEN="$("$GH_BIN" auth token)"
  git -c http.version=HTTP/1.1 -c "url.https://x-access-token:${TOKEN}@github.com/.insteadOf=https://github.com/" push origin main
else
  git -c http.version=HTTP/1.1 push origin main
fi

echo "[4/4] Reloading LaunchAgent (if installed)..."
PLIST="$HOME/Library/LaunchAgents/com.omnibridge.http.plist"
if [[ "$(uname -s)" == "Darwin" && -f "$PLIST" ]]; then
  launchctl kickstart -k "gui/$(id -u)/com.omnibridge.http" 2>/dev/null || {
    launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
  }
  sleep 1
  PORT="${OMNIBRIDGE_HTTP_PORT:-8790}"
  curl -fsS "http://127.0.0.1:${PORT}/health"
  echo
else
  echo "LaunchAgent not found; skipping service reload."
fi

echo "Sync complete: $(git rev-parse --short HEAD)"
