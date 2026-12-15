#!/usr/bin/env bash
# Store the Gemini API key in this project's .env (gitignored) without echoing it to the screen.
set -euo pipefail
cd "$(dirname "$0")/.."
printf "Paste your Gemini API key (hidden), then press Enter: "
read -rs KEY
echo
[ -n "$KEY" ] || { echo "No key entered."; exit 1; }
touch .env && chmod 600 .env
grep -v '^GEMINI_API_KEY=' .env > .env.tmp || true
printf 'GEMINI_API_KEY=%s\n' "$KEY" >> .env.tmp
mv .env.tmp .env && chmod 600 .env
echo "Saved to $(pwd)/.env (not committed, readable only by you)."
