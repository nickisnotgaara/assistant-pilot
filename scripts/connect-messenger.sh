#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
if [[ ! ${1:-} =~ ^(telegram|whatsapp|max)$ || $# -gt 2 || ! ${2:-} =~ ^(--inbox)?$ ]]; then
    echo "Использование: bash scripts/connect-messenger.sh telegram|whatsapp|max [--inbox]" >&2
    exit 2
fi
channel="$1"
unit="flipper-direct@$channel.service"
venv=.pilot/direct/venv
if [[ ! -x "$venv/bin/python" ]]; then
    python3 -m venv --without-pip "$venv"
fi
python3 -m pip --python "$venv" install -q -r scripts/messengers/requirements.txt
mkdir -p "$HOME/.config/systemd/user"
install -m 600 deploy/flipper-direct@.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user stop "$unit"
"$venv/bin/python" scripts/messengers/client.py "$channel" --login
if [[ ${2:-} == --inbox ]]; then
    touch ".pilot/direct/$channel/inbox"
else
    rm -f ".pilot/direct/$channel/inbox"
fi
systemctl --user enable --now "$unit"
echo "Авторизация пройдена. В меню ассистента открой «Проверить подключения»."
