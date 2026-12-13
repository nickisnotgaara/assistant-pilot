#!/usr/bin/env bash
# Установка пилота (OpenClaw) на Linux/macOS: скиллы, реестры.
# Использование:
#   bash scripts/install-pilot.sh
set -euo pipefail

PILOT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKSPACE="${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}"

command -v openclaw >/dev/null || { echo "openclaw не найден: npm install -g openclaw@latest --allow-scripts=openclaw" >&2; exit 1; }

echo "== OpenClaw pilot install =="
echo "Workspace: $WORKSPACE"

mkdir -p "$WORKSPACE/skills" "$WORKSPACE/ledger/docs"
cp -r "$PILOT_ROOT/skills/." "$WORKSPACE/skills/"
echo "Skills -> $WORKSPACE/skills"

[ -f "$WORKSPACE/ledger/objects.json" ] || printf '{\n  "objects": []\n}\n' > "$WORKSPACE/ledger/objects.json"
[ -f "$WORKSPACE/ledger/agreements.jsonl" ] || : > "$WORKSPACE/ledger/agreements.jsonl"
[ -f "$WORKSPACE/ledger/inbox.jsonl" ] || : > "$WORKSPACE/ledger/inbox.jsonl"
[ -f "$WORKSPACE/ledger/drafts.jsonl" ] || : > "$WORKSPACE/ledger/drafts.jsonl"
[ -f "$WORKSPACE/ledger/expenses.csv" ] || printf 'date,object,category,amount,comment,source\n' > "$WORKSPACE/ledger/expenses.csv"
echo "Ledger -> $WORKSPACE/ledger"

echo ""
echo "Готово. Дальше:"
echo "  1. openclaw channels add --channel telegram --token <TOKEN>   # бот-пульт владельца"
echo "  2. openclaw gateway status && openclaw dashboard"
