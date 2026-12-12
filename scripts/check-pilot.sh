#!/usr/bin/env bash
# Runs every offline check of the approval pilot. No keys, no network, no client data.
# Usage: bash scripts/check-pilot.sh
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
command -v openclaw >/dev/null || export PATH="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | tail -1):$PATH"

failed=0
suite() {
    local name="$1"
    shift
    local output
    if output="$("$@" 2>&1)"; then
        echo "OK   $name"
    else
        echo "FAIL $name"
        echo "$output" | tail -40
        failed=1
    fi
}

node tests/check-capabilities.mjs || failed=1
suite "Подтверждения, реестр, сервисы" node --test tests/test_approvals.mjs tests/test_pilot_chat.mjs \
    tests/test_pilot_notices.mjs tests/test_local_actions.mjs tests/test_remote_actions.mjs tests/test_questions.mjs
suite "Почта и распознавание" python3 -m unittest discover -s tests -p 'test_*.py'
suite "Профиль без плагина: только чтение" python3 tests/voice_readonly.py
suite "Сквозной сценарий: Telegram, голос, Mail.ru" python3 tests/voice_approval_e2e.py

cfg="$(mktemp)"
trap 'rm -f "$cfg"' EXIT
python3 - "$cfg" <<'PY'
import json, sys
config = json.load(open("wazzup-ingest/config.example.json"))
config["wazzup"]["allowed_channels"] = ["tg", "wa", "max"]
json.dump(config, open(sys.argv[1], "w"))
PY
suite "Приёмник Wazzup: только журнал" python3 wazzup-ingest/server.py --config "$cfg" --selftest

if [ "$failed" = 0 ]; then echo "Все проверки пройдены."; else echo "Есть ошибки."; fi
exit "$failed"
