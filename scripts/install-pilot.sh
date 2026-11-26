#!/usr/bin/env bash
# Установка пилота (OpenClaw) на Linux/macOS: скиллы, реестры, автоматизации.
# Использование:
#   bash scripts/install-pilot.sh
#   OWNER_TG_ID=6089511983 bash scripts/install-pilot.sh   # сразу с доставкой в Telegram-бота
set -euo pipefail

PILOT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKSPACE="${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}"
OWNER_TG_ID="${OWNER_TG_ID:-}"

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

if [ -d "$PILOT_ROOT/wazzup-ingest" ] && [ ! -d "$WORKSPACE/wazzup-ingest" ]; then
  cp -r "$PILOT_ROOT/wazzup-ingest" "$WORKSPACE/"
  echo "Wazzup ingest -> $WORKSPACE/wazzup-ingest (заполни config.json по config.example.json)"
fi

add_automation() {
  local name="$1" cron="$2" msg="$3"
  openclaw automations list 2>/dev/null | grep -q "$name" && { echo "Автоматизация $name уже есть"; return; }
  local extra=()
  [ -n "$OWNER_TG_ID" ] && extra+=(--announce --channel telegram --to "$OWNER_TG_ID")
  openclaw automations add --name "$name" --cron "$cron" --tz Europe/Moscow --session isolated --agent main --message "$msg" "${extra[@]}" >/dev/null
  echo "Автоматизация: $name ($cron)"
}

add_automation "morning-digest" "0 8 * * *" "Запусти скилл morning-digest и отправь владельцу утренний дайджест."
add_automation "deadline-check" "0 9,17 * * *" "Запусти скилл deadline-monitor: проверь просрочные и горящие договорённости, пришли готовые тексты напоминаний."
add_automation "evening-digest" "0 18 * * *" "Запусти скилл morning-digest в вечернем режиме и пришли дайджест владельцу."

echo ""
echo "Готово. Дальше:"
echo "  1. cp wazzup-ingest/config.example.json $WORKSPACE/wazzup-ingest/config.json  # ключ Wazzup, secret, allowlists"
echo "  2. cp deploy/*.service ~/.config/systemd/user/ && systemctl --user enable --now wazzup-ingest wazzup-tunnel"
echo "  3. openclaw channels add --channel telegram --token <TOKEN>   # бот-пульт владельца"
echo "  4. openclaw gateway status && openclaw dashboard"
