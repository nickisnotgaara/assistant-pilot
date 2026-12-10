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
                posted = {**payload, "message_id": 1000 + len(self.messages), "chat": CHAT, "date": int(time.time()), "from": BOT}
                self.messages.append(posted)
                self.changed.notify_all()
            return self.write_json(posted)
        return self.write_json(True)

    do_GET = do_POST

    def reply_model(self, payload):
        messages = payload["messages"]
        texts = [(i, message_text(m)) for i, m in enumerate(messages) if m["role"] == "user"]
        (name, arguments), start, chosen = plan(texts)
        with self.changed:
            self.plans.append((chosen, name))
            self.payloads.append(payload)
            self.tool_sets.append({tool["function"]["name"] for tool in payload.get("tools", [])})
            self.tool_replies.extend(json.dumps(m["content"], ensure_ascii=False) for m in messages if m["role"] == "tool")
            self.user_texts.extend(text for _, text in texts)
        if any(m["role"] == "tool" for m in messages[start:]):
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
    def text(cls, id, text):
        cls.deliver(message={"message_id": id, "from": USER, "chat": CHAT, "date": int(time.time()), "text": text})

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
                    if button.get("callback_data", "").startswith(f"pflip:{choice}:"))
        cls.deliver(callback_query={"id": id, "from": sender, "chat_instance": "mock", "data": code, "message": message})

    @classmethod
    def wait_replies(cls, count, timeout=30):
        with cls.changed:
            if not cls.changed.wait_for(lambda: len(cls.tool_replies) >= count, timeout):
                raise AssertionError(f"Expected {count} tool replies; got {cls.tool_replies!r}. "
                                     f"Plans: {cls.plans!r}")

    @classmethod
    def wait(cls, predicate, begin=0, timeout=25):
        with cls.changed:
            def match():
                return next((m for m in cls.messages[begin:] if predicate(m)), None)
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
        "print(json.dumps({'reference': 'mailru:INBOX:42:17'} if sys.argv[1] == 'archive' else []))\n"
    )
    shutil.copytree(ROOT / "voice-pilot/workspace", workspace)
    with socket.socket() as port:
        port.bind(("127.0.0.1", 0))
        gateway_port = port.getsockname()[1]
    base = json.loads((ROOT / "voice-pilot/openclaw.json").read_text())
    base["gateway"]["port"] = gateway_port
    base["channels"]["telegram"]["apiRoot"] = f"http://127.0.0.1:{server.server_port}"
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
                Api.wait(lambda m: "Выполнено" in m["text"])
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
            Api.wait(lambda m: "Выполнено" in m["text"], begin)
            calls = [json.loads(line) for line in mail_script.with_suffix(".log").read_text().splitlines()]
            assert calls == [["archive", '{"uid":17,"uidValidity":42}']], calls

            for number, (name, (said, read)) in enumerate({
                "voice-ru": (None, "Электрик закончил разводку"),
                "voice-en": ("apartment renovation", "lenina-12"),
            }.items()):
                begin = len(Api.messages)
                replies = len(Api.tool_replies)
                Api.voice(20 + number, name)
                echo = Api.wait(lambda m: "Распознано" in m["text"], begin, timeout=60)
                transcript = echo["text"].split("Transcript:", 1)[-1].strip()
                if said:
                    assert said in transcript, transcript
                else:
                    # Synthetic Russian speech is unstable on the small model; check the pipeline, not the words.
                    assert re.search(r"[А-Яа-яЁё]", transcript), transcript
                Api.wait_replies(replies + 1)
                with Api.changed:
                    request = json.dumps(Api.payloads[-2:], ensure_ascii=False)
                assert transcript[:60] in request, (transcript, request[-600:])
                assert any(read in reply for reply in Api.tool_replies[replies:])

            assert Api.tool_sets and all(tools == {"pilot_read", "pilot_propose"} for tools in Api.tool_sets)
            print("Telegram delivered cards; foreign click and skip wrote nothing; one owner click wrote one reminder "
                  "and moved one Mail.ru message; Russian and English voice notes reached the model as text.")
        except BaseException:
            log.seek(0)
            print("User texts:", [text[-400:] for text in Api.user_texts[-4:]], file=sys.stderr)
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
