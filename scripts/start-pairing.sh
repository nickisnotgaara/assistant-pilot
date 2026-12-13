#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source .env
: "${PILOT_VOICE_TELEGRAM_ID:?Нужен ID владельца}" "${TELEGRAM_BOT_TOKEN:?Нужен токен Telegram-бота}"
export PILOT_VOICE_TELEGRAM_ID PILOT_VOICE_TELEGRAM_MEMBERS TELEGRAM_BOT_TOKEN
exec .pilot/direct/venv/bin/python scripts/messengers/pairing.py
