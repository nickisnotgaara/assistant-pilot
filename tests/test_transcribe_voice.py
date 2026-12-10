"""CLI checks that use FFmpeg and the cached Whisper model."""

import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "transcribe-voice.py"


class TranscribeVoiceTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def run_cli(self, filename):
        return subprocess.run(
            [sys.executable, str(SCRIPT), filename], cwd=self.folder,
            capture_output=True, timeout=90,
        )

    def write_silence(self, filename, frames):
        with wave.open(str(self.folder / filename), "wb") as audio:
            audio.setparams((1, 2, 16_000, 0, "NONE", ""))
            audio.writeframes(b"\0\0" * frames)

    def test_silence_at_limit_produces_no_text(self):
        filename = "-silence at limit.wav"
        self.write_silence(filename, 120 * 16_000)
        result = self.run_cli(filename)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, b"")

    def test_audio_past_limit_is_rejected_instead_of_truncated(self):
        filename = "too-long.wav"
        self.write_silence(filename, 120 * 16_000 + 1)
        result = self.run_cli(filename)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")

    def test_invalid_audio_is_rejected(self):
        filename = "invalid.ogg"
        (self.folder / filename).write_bytes(b"not audio")
        result = self.run_cli(filename)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
