"""Exercise OpenClaw, Telegram callbacks, voice notes, Mail.ru and the approval database offline."""

import http.server
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"
OWNER = 12345678
USER = {"id": OWNER, "is_bot": False, "first_name": "Tester"}
BOT = {"id": 777000, "is_bot": True, "first_name": "Pilot", "username": "pilot_offline_bot"}
CHAT = {"id": OWNER, "type": "private", "first_name": "Tester"}
MEMBER_ID = 87654321
MEMBER = {"id": MEMBER_ID, "is_bot": False, "first_name": "Client"}
MEMBER_CHAT = {"id": MEMBER_ID, "type": "private", "first_name": "Client"}
FOREIGN_ID = 99999999
FOREIGN = {"id": FOREIGN_ID, "is_bot": False, "first_name": "Stranger"}
FOREIGN_CHAT = {"id": FOREIGN_ID, "type": "private", "first_name": "Stranger"}
REMINDER = {"kind": "reminder.create", "details": {
    "objectId": "lenina-12", "title": "Request the invoice", "due": "2033-04-07T10:00:00+03:00",
}}
MAIL = {"kind": "mailru.archive", "details": {"uid": 17, "uidValidity": 42}}
OBJECTS = {"view": "objects"}
PLANS = {
    11: ("pilot_propose", REMINDER),
    12: ("pilot_propose", REMINDER),
    13: ("pilot_read", OBJECTS),
    14: ("pilot_propose", MAIL),
    20: ("pilot_read", {"view": "object", "details": {"objectId": "lenina-12"}}),
    21: ("pilot_read", OBJECTS),
    30: ("pilot_propose", {**REMINDER, "details": {**REMINDER["details"], "objectId": "client-only"}}),
    32: ("pilot_read", OBJECTS),
    33: ("pilot_read", {"view": "mailru"}),
    34: ("pilot_read", OBJECTS),
}


def plan(texts):
    """Pick the tool call for the latest owner message by its Telegram message ID."""
    for index, text in reversed(texts):
        found = re.search(r'message_id\\?":\\?"(\d+)', text)
        if found and int(found.group(1)) in PLANS:
            return PLANS[int(found.group(1))], index, int(found.group(1))
    return (None, None), texts[-1][0], None


def message_text(message):
    content = message.get("content")
    if isinstance(content, str):
        return content
    return " ".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


class Api(http.server.BaseHTTPRequestHandler):
    changed = threading.Condition()
    updates = []
    messages = []
    tool_sets = []
    tool_replies = []
    user_texts = []
    plans = []
    payloads = []
    summaries = 0

    def log_message(self, *_):
        pass

    def write_json(self, result):
        body = json.dumps({"ok": True, "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def send_file(self, name):
        data = (FIXTURES / name).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "audio/ogg")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path.startswith("/file/"):
            return self.send_file(self.path.rsplit("/", 1)[-1])
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
        if self.path == "/v1/chat/completions":
            return self.reply_model(payload)
        name = self.path.rsplit("/", 1)[-1]
        if name == "getMe":
            return self.write_json(BOT)
        if name == "getWebhookInfo":
            return self.write_json({"url": "", "pending_update_count": 0, "has_custom_certificate": False})
        if name == "getFile":
            path = payload["file_id"] + ".ogg"
            return self.write_json({"file_id": payload["file_id"], "file_unique_id": "u-" + payload["file_id"],
                                    "file_size": (FIXTURES / path).stat().st_size, "file_path": path})
        if name == "getUpdates":
            with self.changed:
                offset = payload.get("offset") or 0
                self.changed.wait_for(lambda: any(u["update_id"] >= offset for u in self.updates), 0.4)
                updates = [u for u in self.updates if u["update_id"] >= offset]
            return self.write_json(updates)
        if name == "sendMessage":
            with self.changed:
                chat = next((c for c in (CHAT, MEMBER_CHAT, FOREIGN_CHAT) if str(c["id"]) == str(payload["chat_id"])),
                            {"id": int(payload["chat_id"]), "type": "private", "first_name": "User"})
                posted = {**payload, "message_id": 1000 + len(self.messages), "chat": chat, "date": int(time.time()), "from": BOT}
                self.messages.append(posted)
                self.changed.notify_all()
            return self.write_json(posted)
        return self.write_json(True)

    do_GET = do_POST

    def reply_model(self, payload):
        messages = payload["messages"]
        texts = [(i, message_text(m)) for i, m in enumerate(messages) if m["role"] == "user"]
        (name, arguments), start, chosen = plan(texts)
        tools = {tool["function"]["name"] for tool in payload.get("tools", [])}
        summary = not tools and any(re.search(r"summary|summariz|compaction|context checkpoint", message_text(m), re.I)
                                    for m in messages if m["role"] in {"developer", "system"})
        with self.changed:
            if summary:
                Api.summaries += 1
            else:
                assert tools == {"pilot_read", "pilot_propose"}, (tools, chosen, message_text(messages[0])[:200])
                self.plans.append((chosen, name))
                self.payloads.append(payload)
                self.tool_sets.append(tools)
                self.tool_replies.extend(json.dumps(m["content"], ensure_ascii=False) for m in messages if m["role"] == "tool")
                self.user_texts.extend(text for _, text in texts)
        if summary:
            delta, stop = {"content": "The owner has been reviewing the property portfolio."}, "stop"
        elif any(m["role"] == "tool" for m in messages[start:]):
            delta, stop = {"content": "Done."}, "stop"
        else:
            if name is None:
                delta, stop = {"content": "No plan for: " + texts[-1][1][-300:]}, "stop"
            else:
                delta, stop = {"tool_calls": [{
                    "index": 0, "id": "call_" + str(len(self.tool_sets)), "type": "function",
                    "function": {"name": name, "arguments": json.dumps(arguments)},
                }]}, "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for part, reason in [({"role": "assistant", **delta}, None), ({}, stop)]:
            chunk = {"id": "offline", "object": "chat.completion.chunk", "created": 0, "model": "test",
                     "choices": [{"index": 0, "delta": part, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    @classmethod
    def deliver(cls, **fields):
        with cls.changed:
            cls.updates.append({"update_id": 100 + len(cls.updates), **fields})
            cls.changed.notify_all()

    @classmethod
    def text(cls, id, text, user=USER, chat=CHAT):
        cls.deliver(message={"message_id": id, "from": user, "chat": chat, "date": int(time.time()), "text": text})

    @classmethod
    def voice(cls, id, name):
        cls.deliver(message={"message_id": id, "from": USER, "chat": CHAT, "date": int(time.time()),
                             "voice": {"file_id": name, "file_unique_id": "u-" + name, "duration": 3, "mime_type": "audio/ogg"}})

    @classmethod
    def click(cls, message, choice, id, sender=USER):
        markup = message["reply_markup"]
        if isinstance(markup, str):
            markup = json.loads(markup)
        code = next(button["callback_data"] for row in markup["inline_keyboard"] for button in row
                    if button.get("callback_data") == f"pflip:{choice}" or
                    button.get("callback_data", "").startswith(f"pflip:{choice}:"))
        cls.deliver(callback_query={"id": id, "from": sender, "chat_instance": "mock", "data": code, "message": message})

    @classmethod
    def wait_replies(cls, count, timeout=30):
        with cls.changed:
            if not cls.changed.wait_for(lambda: len(cls.tool_replies) >= count, timeout):
                raise AssertionError(f"Expected {count} tool replies; got {cls.tool_replies!r}. "
                                     f"Plans: {cls.plans!r}")

    @classmethod
    def wait(cls, predicate, begin=0, timeout=25, chat=None):
        with cls.changed:
            def match():
                return next((m for m in cls.messages[begin:]
                             if (chat is None or m["chat"]["id"] == chat) and predicate(m)), None)
            message = cls.changed.wait_for(match, timeout=timeout)
            if not message:
                raise AssertionError(f"Expected a Telegram reply; got {cls.messages[begin:]!r}. "
                                     f"User texts: {cls.user_texts[-3:]!r}. Tool replies: {cls.tool_replies[-2:]!r}")
            return message


def test_gateway(state, server):
    workspace = state / "workspace"
    config = state / "openclaw.json"
    db = state / "approvals.sqlite"
    mail_script = state / "fake-mail.py"
    mail_script.write_text(
        "import json, pathlib, sys\n"
        "with pathlib.Path(__file__).with_suffix('.log').open('a') as log:\n"
        "    log.write(json.dumps([sys.argv[1], sys.stdin.read()]) + '\\n')\n"
        "print(json.dumps({'reference': 'mailru:INBOX:42:17'} if sys.argv[1] == 'archive' else "
        "{'uid': 17, 'uidValidity': 42, 'subject': 'Invoice'}))\n"
    )
    shutil.copytree(ROOT / "voice-pilot/workspace", workspace)
    shutil.copyfile(workspace / "APPROVAL-AGENTS.md", workspace / "AGENTS.md")
    with socket.socket() as port:
        port.bind(("127.0.0.1", 0))
        gateway_port = port.getsockname()[1]
    base = json.loads((ROOT / "voice-pilot/openclaw.json").read_text())
    base["gateway"]["port"] = gateway_port
    base["channels"]["telegram"]["apiRoot"] = f"http://127.0.0.1:{server.server_port}"
    sys.path.insert(0, str(ROOT / "scripts"))
    from pilot_profiles import configure_profiles
    configure_profiles(base, state, str(OWNER), [str(MEMBER_ID)])
    member = state / "profiles" / str(MEMBER_ID)
    catalog = member / "workspace/objects.json"
    assert json.loads(catalog.read_text()) == {"objects": []}
    catalog.write_text(json.dumps({"objects": [{"id": "client-only", "name": "Client property"}]}))
    base["agents"]["defaults"]["model"]["primary"] = "localtest/test"
    base["models"] = {"providers": {"localtest": {
        "api": "openai-completions", "apiKey": "test", "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
        "models": [{"id": "test", "name": "Test", "contextWindow": 65536}],
    }}}
    config.write_text(json.dumps(base))
    env = dict(os.environ,
               OPENCLAW_STATE_DIR=str(state), OPENCLAW_CONFIG_PATH=str(config), OPENCLAW_GATEWAY_TOKEN="local-offline-test-token",
               PILOT_VOICE_WORKSPACE=str(workspace), PILOT_VOICE_TELEGRAM_ID=str(OWNER), PILOT_VOICE_PYTHON=sys.executable,
               PILOT_VOICE_TRANSCRIBER=str(ROOT / "scripts/transcribe-voice.py"),
               PILOT_APPROVAL_DB=str(db), PILOT_MAIL_SCRIPT=str(mail_script),
               PILOT_MAIL_USER="tester@example.test", PILOT_MAIL_PASSWORD="offline-test", PILOT_MAIL_ARCHIVE_FOLDER="Archive",
               PILOT_APPROVAL_PLUGIN=str(ROOT / "voice-pilot/approval-plugin"),
               TELEGRAM_BOT_TOKEN="777000:offline_test_token_127001")
    subprocess.run(["openclaw", "config", "patch", "--file", str(ROOT / "voice-pilot/approval-config.json")],
                   env=env, check=True, timeout=20)
    with (state / "gateway.log").open("w+") as log:
        gateway = subprocess.Popen(["openclaw", "gateway", "run"], env=env, stdout=log, stderr=log)
        try:
            Api.text(11, "Propose a reminder for the invoice")
            card = Api.wait(lambda m: bool(m.get("reply_markup")))
            system = "\n".join(message_text(m) for m in Api.payloads[0]["messages"] if m["role"] in {"system", "developer"})
            assert "Личный помощник по недвижимости" in system and "В тестовом боте запись отключена" not in system
            assert "Request the invoice" in card["text"] and "2033-04-07T10:00:00+03:00" in card["text"]
            with sqlite3.connect(db) as conn:
                count = lambda: conn.execute("SELECT count(*) FROM pilot_local_events").fetchone()[0]
                assert count() == 0
                Api.click(card, "approve", "foreign", {**USER, "id": OWNER + 1})
                Api.click(card, "skip", "skip")
                Api.wait(lambda m: "Пропущено" in m["text"])
                assert count() == 0
                begin = len(Api.messages)
                Api.text(12, "Propose a reminder again")
                card = Api.wait(lambda m: bool(m.get("reply_markup")), begin)
                Api.click(card, "approve", "approve")
                Api.click(card, "approve", "replayed")
                done = Api.wait(lambda m: "Выполнено" in m["text"])
                Api.wait(lambda m: m is not done and "Выполнено" in m["text"])
                assert count() == 1

            replies = len(Api.tool_replies)
            Api.text(13, "Read the objects")
            Api.wait_replies(replies + 1)
            assert any("lenina-12" in reply for reply in Api.tool_replies[replies:]), (
                Api.plans, Api.tool_replies[-3:], [text[-200:] for text in Api.user_texts[-3:]])

            begin = len(Api.messages)
            Api.text(14, "Archive the invoice mail")
            card = Api.wait(lambda m: bool(m.get("reply_markup")), begin)
            assert "Mail.ru" in card["text"] and "UID письма: 17" in card["text"]
            Api.click(card, "approve", "mail-approve")
            Api.wait(lambda m: "mailru:INBOX:42:17" in m.get("text", ""), begin)
            calls = [json.loads(line) for line in mail_script.with_suffix(".log").read_text().splitlines()]
            assert calls == [["inbox", '{"uid":17}'], ["archive", '{"uid":17,"uidValidity":42}']], calls

            for number, text in enumerate(("Меню", "/start", "/menu"), 15):
                begin = len(Api.messages)
                if text.startswith("/"):
                    Api.deliver(message={"message_id": number, "from": USER, "chat": CHAT, "date": int(time.time()),
                                         "text": text, "entities": [{"type": "bot_command", "offset": 0, "length": len(text)}]})
                else:
                    Api.text(number, text)
                menu = Api.wait(lambda m: "Что проверим" in m.get("text", ""), begin)
                assert all(n != number for n, _ in Api.plans), f"{text} must not require a model turn"
                keyboard = menu["reply_markup"]
                assert keyboard["is_persistent"] and keyboard["resize_keyboard"]
                assert "Мои обещания" in sum(keyboard["keyboard"], [])
            Api.text(18, "Мои обещания")
            Api.wait(lambda m: "Мои обещания: 0" in m.get("text", ""), begin)
            Api.text(19, "Все разделы")
            menu = Api.wait(lambda m: m.get("text") == "Выбери раздел:", begin)
            assert all(n not in (18, 19) for n, _ in Api.plans)
            Api.click(menu, "menu:objects", "read-objects")
            objects = Api.wait(lambda m: "Какой объект открыть" in m.get("text", ""), begin)
            Api.click(objects, "objects", "open-object")
            Api.wait(lambda m: "Ленина" in m.get("text", "") and "Оплачено" in m["text"], begin)
            Api.click(menu, "list:mine", "open-questions")
            Api.wait(lambda m: "Вопросы к тебе: 0" in m.get("text", ""), begin)
            Api.click(menu, "report:evening", "evening-digest")
            report = Api.wait(lambda m: "Вечер · МСК" in m.get("text", ""), begin)
            assert "Открытых вопросов: 0" in report["text"] and "Пробелы" in report["text"]

            for number, (name, (said, read)) in enumerate({
                "voice-ru": ("ремонт квартир", "Электрик закончил разводку"),
                "voice-en": ("apartment renovation", "lenina-12"),
            }.items()):
                begin = len(Api.messages)
                replies = len(Api.tool_replies)
                Api.voice(20 + number, name)
                echo = Api.wait(lambda m: "Распознано" in m["text"], begin, timeout=60)
                transcript = echo["text"].split("Transcript:", 1)[-1].strip()
                assert said in transcript.lower(), transcript
                Api.wait_replies(replies + 1)
                with Api.changed:
                    request = json.dumps(Api.payloads[-2:], ensure_ascii=False)
                assert transcript[:60] in request, (transcript, request[-600:])
                assert any(read in reply for reply in Api.tool_replies[replies:])

            begin = len(Api.messages)
            Api.text(29, "Меню", MEMBER, MEMBER_CHAT)
            Api.wait(lambda m: "Что проверим" in m.get("text", ""), begin, chat=MEMBER_ID)
            assert all(n != 29 for n, _ in Api.plans) and not any(m["chat"]["id"] == OWNER for m in Api.messages[begin:])
            begin = len(Api.messages)
            Api.text(32, "List my properties", MEMBER, MEMBER_CHAT)
            Api.wait(lambda m: "Done." in m.get("text", ""), begin, chat=MEMBER_ID)
            reply = Api.tool_replies[-1]
            assert "client-only" in reply and "lenina-12" not in reply and "Электрик" not in reply
            mail_log = mail_script.with_suffix(".log")
            logged = mail_log.read_bytes() if mail_log.exists() else b""
            begin = len(Api.messages)
            Api.text(33, "Read the inbox", MEMBER, MEMBER_CHAT)
            Api.wait(lambda m: "Done." in m.get("text", ""), begin, chat=MEMBER_ID)
            reply = Api.tool_replies[-1]
            assert "Invoice" not in reply and "client-only" not in reply, reply
            assert (mail_log.read_bytes() if mail_log.exists() else b"") == logged, "A member cannot read the owner's mail"
            begin = len(Api.messages)
            Api.text(30, "Propose a reminder for the invoice", MEMBER, MEMBER_CHAT)
            card = Api.wait(lambda m: "pflip:approve:" in str(m.get("reply_markup")), begin, chat=MEMBER_ID)
            assert not any(m["chat"]["id"] == OWNER and m.get("reply_markup") for m in Api.messages[begin:])
            with sqlite3.connect(db) as owner_db:
                assert not owner_db.execute("SELECT 1 FROM pilot_approvals WHERE owner=?", (str(MEMBER_ID),)).fetchone()
            with sqlite3.connect(member / "approvals.sqlite") as conn:
                count = lambda: conn.execute("SELECT count(*) FROM pilot_local_events").fetchone()[0]
                before, messages = count(), len(Api.messages)
                Api.click(card, "approve", "owner-on-member-card")
                time.sleep(2)
                pending = conn.execute("SELECT id FROM pilot_approvals WHERE owner=? AND status='pending'",
                                       (str(MEMBER_ID),)).fetchall()
                assert count() == before and len(pending) == 1 and pending[0][0] in str(card["reply_markup"]), (
                    "The owner's click must leave the member's card pending")
                assert all(m["chat"]["id"] == MEMBER_ID and not m.get("reply_markup")
                           for m in Api.messages[messages:]), "The owner's click must not send a reply or a new card"
                Api.click(card, "approve", "member-approve", MEMBER)
                Api.wait(lambda m: "Выполнено" in m.get("text", ""), begin, chat=MEMBER_ID)
                assert count() == before + 1
            begin = len(Api.messages)
            Api.text(34, "Show my portfolio again")
            Api.wait(lambda m: "Done." in m.get("text", ""), begin, chat=OWNER)
            reply = Api.tool_replies[-1]
            assert "lenina-12" in reply and "client-only" not in reply, reply
            Api.text(31, "Меню", FOREIGN, FOREIGN_CHAT)
            time.sleep(2)
            assert not any(m["chat"]["id"] == FOREIGN_ID for m in Api.messages), "An account outside the allowlist gets nothing"
            print("Member: own empty workspace, own card and no owner mail; the owner cannot press it; a stranger gets nothing.")

            if "--soak" in sys.argv:
                checks = [
                    ("Что по Ленина?", {"view": "object", "details": {"objectId": "lenina-12"}}, "Электрик"),
                    ("Покажи объекты", OBJECTS, "lenina-12"),
                    ("Что с бюджетом?", {"view": "portfolio"}, "committedKopecks"),
                    ("Какие действия доступны?", {"view": "capabilities"}, "drive.zip"),
                    ("What's the status?", {"view": "digest"}, "unanswered"),
                    ("Рассчитай прибыль", {"view": "scenario", "details": {
                        "purchase": 8000000, "sale": 10100000, "renovation": 1000000, "other": 300000,
                        "dailyCost": 1000, "days": 60, "targetProfit": 500000}}, "740000"),
                ]
                for number in range(101, 195):
                    question, details, expected = checks[number % len(checks)]
                    PLANS[number] = ("pilot_read", details)
                    begin = len(Api.messages)
                    Api.text(number, f"{question} ({number})")
                    Api.wait(lambda m: m.get("text") == "Done.", begin, timeout=40)
                    assert Api.plans[-1][0] == number and expected in Api.tool_replies[-1], number
                    Api.payloads.clear()
                    Api.tool_replies.clear()
                print(f"100 Telegram inputs completed in one gateway session; context summaries: {Api.summaries}.")
            assert Api.tool_sets and all(tools == {"pilot_read", "pilot_propose"} for tools in Api.tool_sets)
            print("Telegram delivered cards; foreign click and skip wrote nothing; one owner click wrote one reminder "
                  "and moved one Mail.ru message; Russian and English voice notes reached the model as text.")
        except BaseException:
            log.seek(0)
            print("User texts:", [text[-400:] for text in Api.user_texts[-4:]], file=sys.stderr)
            print("Bot messages:", [(m["chat"]["id"], str(m.get("text", ""))[:90]) for m in Api.messages[-8:]], file=sys.stderr)
            print("Tool replies:", [reply[:600] for reply in Api.tool_replies[-3:]], file=sys.stderr)
            lines = [line for line in log if "startup phase" not in line and "worker startup state" not in line]
            lines += [line for logfile in (state / "logs").glob("*.log") for line in logfile.read_text().splitlines()
                      if "pilot_propose" in line or "flipper" in line.lower()]
            print("".join(lines[-25:]), file=sys.stderr)
            if db.exists():
                with sqlite3.connect(db) as conn:
                    print("Approval states:", conn.execute("SELECT status FROM pilot_approvals").fetchall(), file=sys.stderr)
            raise
        finally:
            gateway.terminate()
            gateway.wait(timeout=15)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Api) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test_gateway(Path(temp), server)
        finally:
            server.shutdown()
