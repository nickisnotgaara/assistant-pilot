"""Общие части Wazzup-пилота: конфиг, API Wazzup, журнал событий.

Журнал ledger/inbox.jsonl пишут только server.py (входящие из вебхука) и send.py
(исходящие, отправленные через API). Читают status.py и send.py.
"""

import json
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCHEMA = 1

# transport из /v3/channels -> chatType из вебхука
TRANSPORT_TO_CHAT = {"tgapi": "telegram", "wapi": "whatsapp", "max": "max"}
CHAT_TO_TRANSPORT = {"telegram": "tgapi", "telegroup": "tgapi", "whatsapp": "wapi",
                     "whatsgroup": "wapi", "max": "max", "maxgroup": "max"}


def load_config(path=None) -> dict:
    p = Path(path) if path else HERE / "config.json"
    return json.loads(p.read_text(encoding="utf-8"))


def api(c: dict, method: str, path: str, body=None, timeout: int = 30):
    req = urllib.request.Request(
        c["wazzup"]["base_url"].rstrip("/") + path,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None,
        method=method,
        headers={
            "Authorization": f"Bearer {c['wazzup']['api_key']}",
            "Content-Type": "application/json; charset=utf-8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace").strip()
            try:
                return r.status, (json.loads(raw) if raw else {})
            except json.JSONDecodeError:
                return r.status, {"raw": raw[:300]}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, {"error": raw[:300]}
    except urllib.error.URLError as e:
        return 0, {"error": str(e.reason)}


def ledger_dir(c: dict) -> Path:
    return Path(c["ledger_dir"])


def inbox_path(c: dict) -> Path:
    return ledger_dir(c) / "inbox.jsonl"


def state_dir(c: dict) -> Path:
    d = ledger_dir(c).parent / "wazzup-ingest"
    d.mkdir(parents=True, exist_ok=True)
    return d


def parse_ts(s):
    if not s:
        return None
    try:
        d = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def normalize(r: dict) -> dict:
    """Единый вид записи журнала: и новая схема (server/send), и старые записи агента."""
    chat_type = r.get("chat_type") or r.get("channel") or ""
    chat_id = str(r.get("chat_id") or r.get("chat") or "")
    name = r.get("sender") or r.get("chat") or chat_id
    if r.get("chat_id") and r.get("chat") and r.get("chat") != r.get("chat_id"):
        name = r.get("chat")
    return {
        "ts": parse_ts(r.get("date") or r.get("ts") or r.get("received_at")),
        "chat_type": chat_type,
        "transport": CHAT_TO_TRANSPORT.get(chat_type, chat_type),
        "chat_id": chat_id,
        "name": name,
        "is_out": bool(r.get("is_out")),
        "text": r.get("text") or "",
        "source": r.get("source") or "",
        "id": r.get("id"),
    }


def read_journal(c: dict) -> list:
    p = inbox_path(c)
    out = []
    if not p.exists():
        return out
    for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            rec = normalize(json.loads(line))
        except json.JSONDecodeError:
            continue
        if rec["ts"] and rec["chat_id"]:
            out.append(rec)
    out.sort(key=lambda x: x["ts"])
    return out


def append_record(c: dict, rec: dict) -> None:
    p = inbox_path(c)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a", encoding="utf-8") as f:
        f.write(json.dumps(dict(rec, schema=SCHEMA), ensure_ascii=False) + "\n")


def known_contacts(c: dict) -> set:
    """Чаты (chatType, chatId), откуда приходили ВХОДЯЩИЕ: только им можно отвечать."""
    return {(r["chat_type"], r["chat_id"]) for r in read_journal(c) if not r["is_out"]}
