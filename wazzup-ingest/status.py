"""Отчёт по Wazzup-пилоту: каналы, журнал, ждущие ответа, поиск.

Usage:
  python status.py channels                  # каналы Wazzup vs allowlist + адрес вебхука
  python status.py summary [--days 7]         # входящие/исходящие по мессенджерам
  python status.py unanswered [--minutes 240] # чаты, где ждём ответа
  python status.py search "Ленин"             # поиск по тексту журнала
"""

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone

from wazzup_common import (CHAT_TO_TRANSPORT, TRANSPORT_TO_CHAT, api, inbox_path,
                           load_config, read_journal)

MOSCOW = timezone(timedelta(hours=3))


def human(ts) -> str:
    return ts.astimezone(MOSCOW).strftime("%d.%m %H:%M")


def cmd_channels(c: dict) -> None:
    live = api(c, "GET", "/channels")[1]
    live = live if isinstance(live, list) else []
    allowed = set(c["wazzup"].get("allowed_channels") or [])
    print(f"{'транспорт':10} {'state':16} {'в журнале':10} channelId")
    by_transport = {}
    for ch in live:
        by_transport.setdefault(ch.get("transport"), ch)
        mark = "да" if ch.get("channelId") in allowed else "нет"
        print(f"{str(ch.get('transport')):10} {str(ch.get('state')):16} {mark:10} {ch.get('channelId')}")
    missing = allowed - {ch.get("channelId") for ch in live}
    if missing:
        print(f"\nВНИМАНИЕ: в allowed_channels есть канал, которого нет в аккаунте: {sorted(missing)}")
    for t in ("tgapi", "wapi", "max"):
        if t not in by_transport:
            print(f"\nВНИМАНИЕ: в аккаунте нет активного канала {t} — этот мессенджер не читается")
    got = api(c, "GET", "/webhooks")[1]
    want = (c.get("public_base_url") or "").rstrip("/")
    print(f"\nвебхук: {got.get('webhooksUri', '(не задан)')}")
    if want:
        expected = f"{want}/hooks/wazzup/<secret>"
        cur = str(got.get("webhooksUri") or "")
        print(f"ожидается: {expected}")
        print("OK, адрес совпадает" if cur.startswith(want) else "ВНИМАНИЕ: адрес вебхука не совпадает с текущим публичным адресом")


def cmd_summary(c: dict, days: int) -> None:
    since = datetime.now(timezone.utc) - timedelta(days=days)
    rows = read_journal(c)
    first = rows[0]["ts"] if rows else None
    print(f"журнал: {inbox_path(c)}")
    if first:
        print(f"записи есть с {first.astimezone(MOSCOW).strftime('%d.%m %H:%M')} МСК "
              f"({len(rows)} строк, до этого данных в журнале НЕТ)")
    else:
        print("журнал пуст")
        return
    print(f"\nза последние {days} дн. (с {since.astimezone(MOSCOW).strftime('%d.%m')})")
    print(f"{'мессенджер':12} {'входящих':>9} {'исходящих':>9}")
    for t in ("tgapi", "wapi", "max"):
        inp = [r for r in rows if r["transport"] == t and not r["is_out"] and r["ts"] >= since]
        out = [r for r in rows if r["transport"] == t and r["is_out"] and r["ts"] >= since]
        print(f"{TRANSPORT_TO_CHAT.get(t, t):12} {len(inp):>9} {len(out):>9}")
    print(f"\nпоследнее событие: {human(rows[-1]['ts'])} МСК")


def cmd_unanswered(c: dict, minutes: int) -> None:
    rows = read_journal(c)
    now = datetime.now(timezone.utc)
    limit = now - timedelta(minutes=minutes)
    chats = {}
    for r in rows:
        chats.setdefault((r["transport"], r["chat_id"]), []).append(r)
    out = []
    for key, recs in chats.items():
        last = recs[-1]
        if last["is_out"] or last["ts"] > limit:
            continue
        out.append((last["ts"], key, last, sum(1 for x in recs if not x["is_out"])))
    if not out:
        print(f"Чатов, ждущих ответа больше {minutes} мин, нет")
        return
    print(f"Чаты, где ответ не был получен (ждут {minutes} мин и дольше):")
    for ts, (t, cid), last, count in sorted(out):
        age = int((now - ts).total_seconds() // 60)
        print(f"- {TRANSPORT_TO_CHAT.get(t, t)} {cid} ({last['name']}): "
              f"ждут {age} мин, входящих в чате {count}, последнее: {last['text'][:70]!r}")


def cmd_search(c: dict, query: str) -> None:
    q = query.lower()
    hits = [r for r in read_journal(c) if q in (r["text"] or "").lower() or q in (r["name"] or "").lower()]
    if not hits:
        print(f"Совпадений по «{query}» нет")
        return
    for r in hits:
        tag = "→" if r["is_out"] else "←"
        print(f"{human(r['ts'])} {tag} {TRANSPORT_TO_CHAT.get(r['transport'], r['transport'])} "
              f"{r['chat_id']} ({r['name']}): {r['text'][:120]}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["channels", "summary", "unanswered", "search"])
    ap.add_argument("query", nargs="?")
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--minutes", type=int, default=240)
    args = ap.parse_args()
    c = load_config()
    if args.command == "channels":
        return cmd_channels(c)
    if args.command == "summary":
        return cmd_summary(c, args.days)
    if args.command == "unanswered":
        return cmd_unanswered(c, args.minutes)
    if not args.query:
        sys.exit("для search нужен текст запроса")
    cmd_search(c, args.query)


if __name__ == "__main__":
    main()
