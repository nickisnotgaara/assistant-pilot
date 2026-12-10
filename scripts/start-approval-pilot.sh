#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
[[ $# = 1 && "$1" = /* ]] || { echo "Usage: bash scripts/start-approval-pilot.sh /absolute/pilot-state" >&2; exit 2; }
command -v openclaw >/dev/null
command -v ffmpeg >/dev/null
: "${PILOT_VOICE_TELEGRAM_ID:?Set the numeric Telegram ID of the tester}"
: "${TELEGRAM_BOT_TOKEN:?Set a dedicated test bot token}"
: "${DEEPSEEK_API_KEY:?Set the direct DeepSeek API key}"
: "${OPENCLAW_GATEWAY_TOKEN:?Set a separate Gateway token}"
[[ "$PILOT_VOICE_TELEGRAM_ID" =~ ^[1-9][0-9]+$ ]] || exit 2

umask 077
mkdir -p "$1"
state="$(cd "$1" && pwd -P)"
if [[ ! -f "$state/.flipper-pilot" && -n "$(find "$state" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    echo "Pick a new directory. Existing OpenClaw state will not be changed." >&2
    exit 2
fi
export OPENCLAW_STATE_DIR="$state" OPENCLAW_CONFIG_PATH="$state/openclaw.json"
export PILOT_VOICE_WORKSPACE="$state/workspace" PILOT_APPROVAL_DB="$state/approvals.sqlite"
export PILOT_VOICE_PYTHON="${PILOT_VOICE_PYTHON:-$(command -v python3)}"
export PILOT_VOICE_TRANSCRIBER="$root/scripts/transcribe-voice.py"
export PILOT_APPROVAL_PLUGIN="$root/voice-pilot/approval-plugin"
export PILOT_MAIL_SCRIPT="$root/scripts/pilot-mail.py"
export PILOT_DEEPSEEK_PROVIDER="$(find "$HOME/.openclaw/npm/projects" -maxdepth 5 -type d -path '*@openclaw/deepseek-provider' -print -quit 2>/dev/null || true)"
[[ -n "$PILOT_DEEPSEEK_PROVIDER" ]] || { echo "DeepSeek provider is missing. Install it once: openclaw plugins install npm:@openclaw/deepseek-provider" >&2; exit 2; }

if [[ ! -f "$state/.flipper-pilot" ]]; then
    cp "$root/voice-pilot/openclaw.json" "$OPENCLAW_CONFIG_PATH"
    mkdir "$PILOT_VOICE_WORKSPACE"
    cp "$root/voice-pilot/workspace/APPROVAL-AGENTS.md" "$PILOT_VOICE_WORKSPACE/AGENTS.md"
    cp "$root/voice-pilot/workspace/objects.json" "$PILOT_VOICE_WORKSPACE/objects.json"
    openclaw config patch --file "$root/voice-pilot/approval-config.json"
    # Arrays replace, so both plugin paths go in one patch.
    printf '{"plugins":{"load":{"paths":["${PILOT_APPROVAL_PLUGIN}","${PILOT_DEEPSEEK_PROVIDER}"]}}}\n' > "$state/provider-paths.json"
    openclaw config patch --file "$state/provider-paths.json"
    : > "$state/.flipper-pilot"
fi
openclaw config validate
exec openclaw gateway run
