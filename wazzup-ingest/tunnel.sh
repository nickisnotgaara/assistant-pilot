#!/usr/bin/env bash
# Поднимает публичный адрес для вебхуков Wazzup и держит webhooksUri в актуальном виде.
#
# Режимы:
#   public_base_url в config.json задан  -> используем его (named tunnel / tailscale funnel / домен)
#   public_base_url пуст                 -> cloudflared quick tunnel (адрес меняется при рестарте)
#
# Скрипт обязательно: ждёт, пока адрес реально отвечает, прежде чем ставить его в Wazzup
# (PATCH без ответа 200 отклоняется, и вебхук остаётся на старом адресе), повторяет при
# сбое и следит за дрейфом адреса в фоне.
set -euo pipefail

HERE="$HOME/.openclaw/workspace/wazzup-ingest"
CFG="$HERE/config.json"
LOG="$HERE/.cloudflared.log"
CF="$HOME/.local/bin/cloudflared"
STATE="$HERE/.public-url"
SECRET=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['wazzup']['webhook_secret'])" "$CFG")
FIXED=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['wazzup'].get('public_base_url') or '')" "$CFG")

health_ok() {
  curl -sf -m 15 "$1/healthz" >/dev/null
}

register() {
  python3 "$HERE/send.py" --register-webhook "$1/hooks/wazzup/$SECRET"
}

ensure_registered() {
  local url="$1"
  health_ok "$url" || return 1
  local want="$url/hooks/wazzup/$SECRET"
  local have
  have=$(python3 - "$CFG" "$SECRET" <<'PY'
import json, sys, urllib.request
cfg = json.load(open(sys.argv[1]))
req = urllib.request.Request(cfg["wazzup"]["base_url"] + "/webhooks",
                             headers={"Authorization": "Bearer " + cfg["wazzup"]["api_key"]})
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        print(json.load(r).get("webhooksUri", ""))
except Exception as e:
    print("ERR:" + str(e))
PY
)
  if [ "$have" = "$want" ]; then
    echo "вебхук уже указывает на $url"
    return 0
  fi
  register "$url"
}

# ---- 1. публичный адрес --------------------------------------------------
if [ -n "$FIXED" ]; then
  echo "публичный адрес из конфига: $FIXED"
  PUBLIC="$FIXED"
  kill "${PID:-0}" 2>/dev/null || true
else
  : > "$LOG"
  "$CF" tunnel --url http://127.0.0.1:8788 --no-autoupdate >"$LOG" 2>&1 &
  PID=$!
  trap 'kill "${PID:-0}" 2>/dev/null || true' EXIT
  PUBLIC=""
  for _ in $(seq 1 120); do
    # берём именно адрес туннеля, не api.trycloudflare.com
    PUBLIC=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | grep -v 'api\.trycloudflare' | head -1 || true)
    [ -n "$PUBLIC" ] && break
    kill -0 "$PID" 2>/dev/null || { echo "cloudflared упал, см. $LOG" >&2; exit 1; }
    sleep 1
  done
  [ -n "$PUBLIC" ] || { echo "адрес туннеля не получен, см. $LOG" >&2; exit 1; }
  echo "туннель: $PUBLIC"
  # ждём, пока адрес отвечает, иначе PATCH в Wazzup упадёт с WEBHOOKS_REQUEST_ERROR
  for _ in $(seq 1 30); do
    health_ok "$PUBLIC" && break
    sleep 2
  done
fi

# ---- 2. регистрация вебхука с повторами ----------------------------------
ok=""
for _ in $(seq 1 8); do
  OUT=$(ensure_registered "$PUBLIC" 2>&1 || true)
  echo "$OUT"
  if printf '%s' "$OUT" | grep -qE "WEBHOOK OK|уже указывает"; then
    ok=1
    break
  fi
  sleep 10
done
[ -n "$ok" ] || { echo "регистрация вебхука не подтвердилась" >&2; exit 1; }
echo "$PUBLIC" > "$STATE"

# ---- 3. надзор: адрес жив, вебхук не съехал ------------------------------
while :; do
  sleep 120
  if ! health_ok "$PUBLIC"; then
    echo "публичный адрес $PUBLIC не отвечает" >&2
    exit 1
  fi
  # раз в 10 минут сверяем адрес в Wazzup с нашим
  if [ $(( $(date +%s) / 600 )) -ne "${LAST_CHECK:-0}" ]; then
    LAST_CHECK=$(( $(date +%s) / 600 ))
    ensure_registered "$PUBLIC" >/dev/null 2>&1 || echo "сверка адреса в Wazzup не прошла" >&2
  fi
done
