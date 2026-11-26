"""Отправка сообщений через Wazzup24 API (WhatsApp / Telegram / MAX) и служебные операции.

Usage:
  python send.py --list-channels
  python send.py --check-config
  python send.py --register-webhook https://<public-host>/hooks/wazzup/<secret>
  python send.py --send --chat-type telegram --chat-id 6089511983 --text "Привет"
  python send.py --send --chat-type max --phone 79000000000 --text "Привет" --dry-run
"""

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from wazzup_common import (CHAT_TO_TRANSPORT, api, append_record,
                           known_contacts, load_config)

ALLOWED_SEND = {"whatsapp", "whatsgroup", "telegram", "telegroup", "max", "maxgroup"}


def list_channels(c: dict) -> None:
    code, data = api(c, "GET", "/channels")
    print(f"HTTP {code}")
    allowed = set(c["wazzup"].get("allowed_channels") or [])
    for ch in data if isinstance(data, list) else []:
        print(f"{'OK ' if ch.get('channelId') in allowed else '---'} {str(ch.get('transport')):8} "
              f"{ch.get('channelId')} state={ch.get('state')} plainId={ch.get('plainId')}")


def check_config(c: dict) -> None:
    """Сверяет allowlist с реальным аккаунтом. Нашла бы опечатку в ID канала MAX."""
    code, live = api(c, "GET", "/channels")
    if code != 200 or not isinstance(live, list):
        sys.exit(f"GET /channels не прошёл: HTTP {code} {live}")
    live_ids = {ch.get("channelId") for ch in live}
    allowed = set(c["wazzup"].get("allowed_channels") or [])
    ok = True
    for ch in live:
        state = ch.get("state")
        mark = "принимаем" if ch.get("channelId") in allowed else "пропускаем"
        print(f"{str(ch.get('transport')):8} {state:16} {mark:12} {ch.get('channelId')}")
        if ch.get("channelId") in allowed and state != "active":
            print(f"   ВНИМАНИЕ: канал в allowlist, но state={state} — сообщения не будут приходить")
    for bad in sorted(allowed - live_ids):
        print(f"ОШИБКА: allowed_channels содержит несуществующий канал {bad} — его сообщения отбрасываются")
        ok = False
    for t in ("tgapi", "wapi", "max"):
        if t not in {ch.get("transport") for ch in live if ch.get("state") == "active"}:
            print(f"ВНИМАНИЕ: активного канала {t} в аккаунте нет")
    print(f"\nканалы, которые принимаем: "
          f"{[ch.get('transport') for ch in live if ch.get('channelId') in allowed and ch.get('state') == 'active']}")
    sys.exit(0 if ok else 1)


def register_webhook(c: dict, url: str) -> None:
    code, cur = api(c, "GET", "/webhooks")
    subs = (cur or {}).get("subscriptions") or {
        "messagesAndStatuses": True, "channelsUpdates": True, "wabaTemplatesStatus": True,
    }
    code2, res = api(c, "PATCH", "/webhooks", {"webhooksUri": url, "subscriptions": subs})
    code3, after = api(c, "GET", "/webhooks")
    print(f"GET -> {code} {cur}\nPATCH -> {code2} {res}\nverify -> {code3} {after}")
    if code2 == 200 and (after or {}).get("webhooksUri") == url:
        print("WEBHOOK OK")
    else:
        print("WEBHOOK НЕ ОБНОВИЛСЯ: адрес не принят, сообщения пойдут на старый адрес")


def resolve_channel(c: dict, chat_type: str, explicit: str | None) -> str:
    if explicit:
        return explicit
    code, data = api(c, "GET", "/channels")
    transport = CHAT_TO_TRANSPORT.get(chat_type)
    found = [ch for ch in (data or []) if ch.get("transport") == transport and ch.get("state") == "active"]
    if not found:
        sys.exit(f"нет активного канала для chatType={chat_type} (transport={transport})")
    if len(found) > 1:
        sys.exit(f"несколько каналов {transport}, укажи --channel-id: {[f['channelId'] for f in found]}")
    return found[0]["channelId"]


HINTS = {
    "CHAT_IS_BLOCKED": "этот чат ещё не существует в Wazzup: напиши контакту с телефона клиента "
                       "один раз (или укажи --username/--phone), после этого чат появится и отправка пойдёт",
    "MESSAGES_NOT_TEXT_FIRST": "тариф Wazzup «Inbox» не разрешает писать первым; нужен входящий от контакта",
    "CHANNEL_UNAVAILABLE": "канал недоступен (телефон offline / нужен QR) — проверь state в ЛК Wazzup",
    "CHANNEL_BLOCKED": "канал заблокирован в Wazzup",
    "BAD_CONTACT": "номера нет в WhatsApp или устаревшая версия приложения",
    "MESSAGES_TOO_LONG_TELEGRAM": "текст длиннее лимита Telegram (4096 символов)",
}


def explain(res: dict) -> str:
    codes = []
    for item in res.get("data") or []:
        if isinstance(item, dict) and item.get("code"):
            codes.append(item["code"])
    if res.get("error"):
        codes.append(str(res["error"]))
    out = []
    for code in codes:
        hint = HINTS.get(code)
        if hint:
            out.append(f"{code}: {hint}")
    return ("\nПодсказка: " + "; ".join(out)) if out else ""


def send(c: dict, args) -> None:
    w = c["wazzup"]
    allow = {str(x) for x in w.get("send_allowlist", [])}
    if args.chat_type not in ALLOWED_SEND:
        sys.exit(f"chatType должен быть одним из {sorted(ALLOWED_SEND)}")
    if not args.chat_id and not (args.phone or args.username):
        sys.exit("нужен --chat-id либо --phone/--username")
    if args.chat_id and allow:
        allowed = (str(args.chat_id) in allow) or (
            "known-contacts" in allow and (args.chat_type, str(args.chat_id)) in known_contacts(c)
        )
        if not allowed:
            sys.exit(f"BLOCKED: {args.chat_type}:{args.chat_id} не разрешён "
                     f"(send_allowlist={sorted(allow)}, известных контактов: {len(known_contacts(c))})")
    body = {
        "channelId": resolve_channel(c, args.chat_type, args.channel_id),
        "chatType": args.chat_type,
        "text": args.text,
        "clearUnanswered": bool(w.get("send_clear_unanswered", False)),
    }
    if args.chat_id:
        body["chatId"] = str(args.chat_id)
    if args.phone:
        body["phone"] = str(args.phone)
    if args.username:
        body["username"] = args.username
    if args.crm_message_id:
        body["crmMessageId"] = args.crm_message_id
    if args.dry_run:
        print("[dry-run]", json.dumps(body, ensure_ascii=False, indent=1))
        return
    code, res = api(c, "POST", "/message", body)
    print(f"HTTP {code} {json.dumps(res, ensure_ascii=False)}")
    if code not in (200, 201):
        print(explain(res))
        sys.exit(1)
    # ответ владельца с телефона должен закрывать «ждут ответа» в status.py
    now = datetime.now(timezone.utc).isoformat()
    append_record(c, {
        "id": res.get("messageId"), "via": "send-api",
        "channel_id": body["channelId"], "chat_type": body["chatType"],
        "chat_id": str(res.get("chatId") or args.chat_id or args.phone or ""),
        "chat": args.phone or args.chat_id or "",
        "sender": "владелец", "date": now, "received_at": now,
        "type": "text", "is_out": True, "text": args.text,
        "source": f"wazzup:{body['chatType']}:{args.chat_id or args.phone}#{res.get('messageId')}",
    })


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--list-channels", action="store_true")
    ap.add_argument("--check-config", action="store_true")
    ap.add_argument("--register-webhook", metavar="URL")
    ap.add_argument("--send", action="store_true")
    ap.add_argument("--chat-type", choices=sorted(ALLOWED_SEND))
    ap.add_argument("--chat-id")
    ap.add_argument("--channel-id")
    ap.add_argument("--phone")
    ap.add_argument("--username")
    ap.add_argument("--text")
    ap.add_argument("--crm-message-id")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    c = load_config()
    if args.list_channels:
        return list_channels(c)
    if args.check_config:
        return check_config(c)
    if args.register_webhook:
        return register_webhook(c, args.register_webhook)
    if args.send:
        if not args.text:
            sys.exit("--text обязателен")
        if not args.chat_type:
            sys.exit("--chat-type обязателен")
        return send(c, args)
    ap.print_help()


if __name__ == "__main__":
    main()
