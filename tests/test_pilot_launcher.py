"""Check the project-local launcher without a Telegram bot or model key."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PilotLauncherTest(unittest.TestCase):
    def test_launch_from_outside_the_project_keeps_data_on_restart(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "assistant pilot"
            scripts = root / "scripts"
            scripts.mkdir(parents=True)
            script = scripts / "start-approval-pilot.sh"
            shutil.copyfile(ROOT / "scripts" / script.name, script)
            shutil.copyfile(ROOT / "scripts" / "pilot_profiles.py", scripts / "pilot_profiles.py")
            source = root / "voice-pilot"
            shutil.copytree(ROOT / "voice-pilot", source)
            (root / ".env").write_text(
                "PILOT_VOICE_TELEGRAM_ID=12345678\n"
                "TELEGRAM_BOT_TOKEN=test-telegram-token\nDEEPSEEK_API_KEY=test-deepseek-key\n"
            )

            bin_dir = root / "bin"
            bin_dir.mkdir()
            for name in ("openclaw", "ffmpeg"):
                command = bin_dir / name
                command.write_text("#!/bin/sh\n"
                                   "test \"$1 $2\" = 'config validate' && test -s \"$OPENCLAW_CONFIG_PATH\"\n")
                command.chmod(0o700)
            env = {
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
                "HOME": temp,
                "PILOT_DEEPSEEK_PROVIDER": str(bin_dir),
            }

            def check():
                subprocess.run(["bash", str(script), "--check"], cwd=temp, env=env,
                               check=True, capture_output=True, text=True)

            check()
            state = root / ".pilot"
            token = state / "gateway.token"
            first_token = token.read_bytes()
            catalog = state / "workspace" / "objects.json"
            catalog.write_text('{"objects":[]}\n')
            (source / "workspace" / "APPROVAL-AGENTS.md").write_text("Updated instructions\n")
            config = json.loads((source / "openclaw.json").read_text())
            config["gateway"]["port"] = 18820
            (source / "openclaw.json").write_text(json.dumps(config))

            check()
            current = (state / "openclaw.json").read_text()
            self.assertEqual(json.loads(current)["gateway"]["port"], 18820)
            self.assertEqual(json.loads(current)["tools"]["allow"], ["pilot_read", "pilot_propose"])
            self.assertNotIn("test-deepseek-key", current)
            self.assertNotIn("test-telegram-token", current)
            self.assertEqual((state / "workspace" / "AGENTS.md").read_text(), "Updated instructions\n")
            self.assertEqual(catalog.read_text(), '{"objects":[]}\n')
            self.assertEqual(token.read_bytes(), first_token)
