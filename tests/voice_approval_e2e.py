"""Exercise OpenClaw, the Telegram callback, and the approval database offline."""

import http.server
import json
import os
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
OWNER = 12345678
USER = {"id": OWNER, "is_bot": False, "first_name": "Tester"}
BOT = {"id": 777000, "is_bot": True, "first_name": "Pilot", "username": "pilot_offline_bot"}
CHAT = {"id": OWNER, "type": "private", "first_name": "Tester"}
ACTION = {"kind": "reminder.create", "details": {
    "objectId": "lenina-12", "title": "Request the invoice", "due": "2033-04-07T10:00:00+03:00",
}}


class Api(http.server.BaseHTTPRequestHandler):
    changed = threading.Condition()
    updates = []
    messages = []
    tool_sets = []
    tool_replies = []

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

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
        if self.path == "/v1/chat/completions":
            return self.reply_model(payload)
        name = self.path.rsplit("/", 1)[-1]
        if name == "getMe":
            return self.write_json(BOT)
        if name == "getWebhookInfo":
            return self.write_json({"url": "", "pending_update_count": 0, "has_custom_certificate": False})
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
        with self.changed:
            self.tool_sets.append({tool["function"]["name"] for tool in payload.get("tools", [])})
            self.tool_replies.extend(m["content"] for m in messages if m["role"] == "tool")
        tool_used = any(m["role"] == "tool" for m in messages[messages.index(
            next(m for m in reversed(messages) if m["role"] == "user")
        ):])
        if tool_used:
            delta, stop = {"content": "The proposal is ready for your review."}, "stop"
        else:
            delta, stop = {"tool_calls": [{
                "index": 0, "id": "call_" + str(len(self.tool_sets)), "type": "function",
                "function": {"name": "pilot_propose", "arguments": json.dumps(ACTION)},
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
    def click(cls, message, choice, id, sender=USER):
        markup = message["reply_markup"]
        if isinstance(markup, str):
            markup = json.loads(markup)
        code = next(button["callback_data"] for row in markup["inline_keyboard"] for button in row
                    if button.get("callback_data", "").startswith(f"pflip:{choice}:"))
        cls.deliver(callback_query={"id": id, "from": sender, "chat_instance": "mock", "data": code, "message": message})

    @classmethod
    def wait(cls, predicate, begin=0):
        with cls.changed:
            def match():
                return next((m for m in cls.messages[begin:] if predicate(m)), None)
            message = cls.changed.wait_for(match, timeout=25)
            if not message:
                raise AssertionError(f"Expected a Telegram reply; got {cls.messages!r}. Tool replies: {cls.tool_replies!r}")
            return message


def test_gateway(state, server):
    workspace = state / "workspace"
    config = state / "openclaw.json"
    db = state / "approvals.sqlite"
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
               PILOT_APPROVAL_DB=str(db), PILOT_MAIL_SCRIPT=str(ROOT / "scripts/pilot-mail.py"),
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
                Api.text(12, "Please propose the reminder again")
                card = Api.wait(lambda m: bool(m.get("reply_markup")), begin)
                Api.click(card, "approve", "approve")
                Api.click(card, "approve", "replayed")
                Api.wait(lambda m: "Выполнено" in m["text"])
                assert count() == 1
            assert Api.tool_sets and all(tools == {"pilot_read", "pilot_propose"} for tools in Api.tool_sets)
            print("Telegram delivered a preview; foreign approval and skip wrote nothing; one owner click wrote exactly one reminder.")
        except BaseException:
            log.seek(0)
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
