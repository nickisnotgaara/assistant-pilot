"""Run the voice profile against a local reply model and inspect its actual tools."""

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ReplyModel(http.server.BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *_):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.requests.append(request)
        if any(message["role"] == "tool" for message in request["messages"]):
            reply, stop = {"content": "Read the test object."}, "stop"
        else:
            reply = {"tool_calls": [{
                "index": 0,
                "id": "call_read",
                "type": "function",
                "function": {"name": "read", "arguments": '{"path":"objects.json"}'},
            }]}
            stop = "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"role": "assistant", **reply}, None), ({}, stop)]:
            chunk = {
                "id": "test", "object": "chat.completion.chunk", "created": 0,
                "model": "voice-test",
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def main():
    with tempfile.TemporaryDirectory() as temp, http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), ReplyModel
    ) as server:
        state = Path(temp)
        workspace = state / "workspace"
        config = state / "openclaw.json"
        shutil.copytree(ROOT / "voice-pilot/workspace", workspace)
        shutil.copyfile(ROOT / "voice-pilot/openclaw.json", config)
        env = dict(
            os.environ, OPENCLAW_STATE_DIR=str(state), OPENCLAW_CONFIG_PATH=str(config),
            PILOT_VOICE_WORKSPACE=str(workspace), PILOT_VOICE_TELEGRAM_ID="12345678",
            PILOT_VOICE_PYTHON=sys.executable,
            PILOT_VOICE_TRANSCRIBER=str(ROOT / "scripts/transcribe-voice.py"),
        )
        provider = {
            "api": "openai-completions", "apiKey": "test",
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": "voice-test", "name": "Voice Test", "contextWindow": 65536}],
        }
        before = (workspace / "objects.json").read_bytes()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            subprocess.run([
                "openclaw", "agent", "exec", "--config", str(config),
                "--state-dir", temp, "--cwd", str(workspace),
                "--model", "localtest/voice-test", "--config-override",
                json.dumps({"models": {"providers": {"localtest": provider}}}),
                "--timeout", "20", "What is the status of the apartment renovation?",
            ], env=env, check=True, timeout=35)
        finally:
            server.shutdown()
        for request in ReplyModel.requests:
            tools = {tool["function"]["name"] for tool in request["tools"]}
            assert tools == {"read"}, tools
        messages = [m for r in ReplyModel.requests for m in r["messages"] if m["role"] == "tool"]
        assert any("Электрик закончил разводку" in json.dumps(m["content"], ensure_ascii=False) for m in messages)
        assert (workspace / "objects.json").read_bytes() == before
        print("Profile read the test object and exposed no write or send tools.")


if __name__ == "__main__":
    main()
