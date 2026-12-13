#!/usr/bin/env bash
set -euo pipefail
state=.pilot/control
mkdir -p -m 700 "$state"
rm -f "$state/origin"
cloudflared="$(command -v cloudflared || true)"
[[ -n "$cloudflared" ]] || cloudflared="$HOME/.local/bin/cloudflared"
"$cloudflared" tunnel --url http://127.0.0.1:18819 --no-autoupdate >"$state/tunnel.log" 2>&1 &
pid=$!
trap 'rm -f "$state/origin"; kill "$pid" 2>/dev/null || true' EXIT
for _ in {1..90}; do
    kill -0 "$pid"
    url="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$state/tunnel.log" | grep -v 'api.trycloudflare' | head -1 || true)"
    if [[ -n "$url" ]] && curl -fsS --max-time 8 "$url/health" >/dev/null; then
        echo "$url" > "$state/origin"
        wait "$pid"
        exit
    fi
    sleep 2
done
exit 1
