#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
check=false
if [[ "${1:-}" == --connections ]]; then
    cd "$root"
    set -a
    source .env
    set +a
    exec node scripts/check-connections.mjs
fi
if [[ "${1:-}" == --check ]]; then
    check=true
    shift
fi
state_dir="${1:-$root/.pilot}"
[[ $# -le 1 && "$state_dir" = /* ]] || { echo "Usage: bash scripts/start-approval-pilot.sh [--check] [/absolute/pilot-state]" >&2; exit 2; }

if [[ -f "$root/.env" ]]; then
    set -a
    source "$root/.env"
    set +a
fi

# systemd units start without the interactive PATH; find Node/OpenClaw if needed.
if ! command -v openclaw >/dev/null && [[ -d "$HOME/.nvm/versions/node" ]]; then
    node_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
    [[ -n "$node_bin" ]] && export PATH="$node_bin:$PATH"
fi

command -v openclaw >/dev/null
command -v ffmpeg >/dev/null
: "${PILOT_VOICE_TELEGRAM_ID:?Set the numeric Telegram ID of the tester}"
: "${TELEGRAM_BOT_TOKEN:?Set a dedicated test bot token}"
: "${DEEPSEEK_API_KEY:?Set the direct DeepSeek API key}"
[[ "$PILOT_VOICE_TELEGRAM_ID" =~ ^[1-9][0-9]+$ ]] || exit 2
[[ "${PILOT_VOICE_TELEGRAM_MEMBERS:-}" =~ ^$|^[1-9][0-9]*(,[1-9][0-9]*)*$ ]] || {
    echo "PILOT_VOICE_TELEGRAM_MEMBERS must be comma-separated Telegram IDs" >&2
    exit 2
}

python="$(command -v python3)"
if [[ -x "$root/.venv/bin/python" ]]; then python="$root/.venv/bin/python"; fi
export PILOT_VOICE_PYTHON="${PILOT_VOICE_PYTHON:-$python}"
if [[ -z "${PILOT_DEEPSEEK_PROVIDER:-}" ]]; then
    PILOT_DEEPSEEK_PROVIDER="$(find "$HOME/.openclaw/npm/projects" -maxdepth 5 -type d -path '*@openclaw/deepseek-provider' -print -quit 2>/dev/null || true)"
fi
[[ -d "$PILOT_DEEPSEEK_PROVIDER" ]] || { echo "DeepSeek provider is missing. Install it once: openclaw plugins install npm:@openclaw/deepseek-provider" >&2; exit 2; }
export PILOT_DEEPSEEK_PROVIDER

umask 077
mkdir -p "$state_dir"
state="$(cd "$state_dir" && pwd -P)"
if [[ ! -f "$state/.flipper-pilot" && -n "$(find "$state" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    echo "Pick a new directory. Existing OpenClaw state will not be changed." >&2
    exit 2
fi
: >> "$state/.flipper-pilot"
export OPENCLAW_STATE_DIR="$state" OPENCLAW_CONFIG_PATH="$state/openclaw.json"
export PILOT_VOICE_WORKSPACE="$state/workspace" PILOT_APPROVAL_DB="$state/approvals.sqlite"
export PILOT_PAIRING_DIR="$state/pairing"
export PILOT_VOICE_TRANSCRIBER="$root/scripts/transcribe-voice.py"
export PILOT_APPROVAL_PLUGIN="$root/voice-pilot/approval-plugin"
export PILOT_MAIL_SCRIPT="$root/scripts/pilot-mail.py"
export PILOT_EXPORT_SCRIPT="$root/scripts/export-sheet.py"
export PILOT_DOCUMENT_SCRIPT="$root/scripts/read-document.py"

if [[ -z "${OPENCLAW_GATEWAY_TOKEN:-}" ]]; then
    if [[ ! -s "$state/gateway.token" ]]; then
        "$python" -c 'import secrets; print(secrets.token_hex(32))' > "$state/gateway.token"
    fi
    export OPENCLAW_GATEWAY_TOKEN="$(<"$state/gateway.token")"
fi

mkdir -p "$PILOT_VOICE_WORKSPACE"
if [[ -n "${PILOT_ARCHIVE_WORKSPACE:-}" && $# = 0 ]]; then
    "$python" "$root/scripts/prepare-workspace.py"
elif [[ ! -e "$PILOT_VOICE_WORKSPACE/objects.json" ]]; then
    cp "$root/voice-pilot/workspace/objects.json" "$PILOT_VOICE_WORKSPACE/objects.json"
fi

if [[ $# = 0 || ! -f "$OPENCLAW_CONFIG_PATH" ]]; then
    candidate="$(mktemp "$state/.config.XXXXXX")"
    trap 'rm -f -- "$candidate"' EXIT
    "$python" - "$root/voice-pilot" "$candidate" <<'PY'
import json
import os
import sys
from pathlib import Path

source, target = map(Path, sys.argv[1:])
config = json.loads((source / "openclaw.json").read_text())
approval = json.loads((source / "approval-config.json").read_text())

def merge(base, override):
    for key, value in override.items():
        if isinstance(base.get(key), dict) and isinstance(value, dict):
            merge(base[key], value)
        else:
            base[key] = value

merge(config, approval)
members = [m for m in os.environ.get("PILOT_VOICE_TELEGRAM_MEMBERS", "").split(",") if m]
sys.path.insert(0, str(source.parent / "scripts"))
from pilot_profiles import configure_profiles
owner_access = os.environ.get("PILOT_VOICE_TELEGRAM_OWNER_ACCESS", "1").strip() != "0"
configure_profiles(config, target.parent, os.environ["PILOT_VOICE_TELEGRAM_ID"], members, owner_access=owner_access)
origin = os.environ.get("PILOT_PUBLIC_ORIGIN", "").strip()
if not origin:
    path = target.parent / "control" / "origin"
    origin = path.read_text().strip() if path.is_file() else ""
if origin.startswith("https://"):
    config["gateway"]["publicOrigin"] = origin
    config["gateway"].setdefault("controlUi", {})["allowedOrigins"] = [origin]
    config["gateway"]["trustedProxies"] = ["127.0.0.1", "::1"]
config["plugins"]["load"]["paths"].append("${PILOT_DEEPSEEK_PROVIDER}")
target.write_text(json.dumps(config, indent=2) + "\n")
PY
    OPENCLAW_CONFIG_PATH="$candidate" openclaw config validate
    mv -f -- "$candidate" "$OPENCLAW_CONFIG_PATH"
    trap - EXIT
    cp "$root/voice-pilot/workspace/APPROVAL-AGENTS.md" "$PILOT_VOICE_WORKSPACE/AGENTS.md"
else
    openclaw config validate
fi

if $check; then
    echo "Pilot is configured: $state"
    exit
fi
exec openclaw gateway run
