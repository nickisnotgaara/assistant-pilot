#!/usr/bin/env python3
"""Transcribe one local voice note with the cached multilingual Whisper model."""

import os
import stat
import subprocess
import sys
from pathlib import Path

SAMPLE_RATE = 16_000
MAX_SECONDS = 120


def decode_pcm(path: str) -> bytes:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as source:
        fd = source.fileno()
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("expected a regular local audio file")
        pcm = subprocess.run(
            [
                "ffmpeg", "-nostdin", "-v", "error", "-xerror",
                "-protocol_whitelist", "fd",
                "-format_whitelist", "ogg,matroska,wav,mp3,flac,aac,mov",
                "-fd", str(fd), "-i", "fd:", "-map", "0:a:0",
                # Set timestamps by sample count, not by container metadata.
                "-af", f"aresample={SAMPLE_RATE},asetpts=N/SR/TB", "-ac", "1",
                "-t", f"{MAX_SECONDS}.01", "-f", "s16le", "pipe:1",
            ],
            pass_fds=(fd,), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            check=True, timeout=20,
        ).stdout
    if not pcm:
        raise ValueError("audio contains no samples")
    if len(pcm) > MAX_SECONDS * SAMPLE_RATE * 2:
        raise ValueError(f"audio exceeds {MAX_SECONDS} seconds")
    return pcm


def transcribe(pcm: bytes) -> str:
    import numpy as np
    from faster_whisper import WhisperModel
    from faster_whisper.utils import download_model

    cached = Path(download_model("small", local_files_only=True))
    # faster-whisper otherwise fetches a fallback tokenizer even in local-only mode.
    if not (cached / "tokenizer.json").is_file():
        raise ValueError("cached Whisper small model is missing tokenizer.json")
    model = WhisperModel(str(cached), device="cpu", compute_type="int8", local_files_only=True)
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    _, _, scores = model.detect_language(audio)
    language, _ = max((score for score in scores if score[0] in {"en", "ru"}), key=lambda score: score[1])
    segments, _ = model.transcribe(audio, language=language, task="transcribe", vad_filter=True)
    return " ".join(segment.text.strip() for segment in segments).strip()


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 scripts/transcribe-voice.py <local-audio-path>")
    try:
        text = transcribe(decode_pcm(sys.argv[1]))
    except subprocess.CalledProcessError:
        sys.exit("transcribe-voice: unsupported or invalid audio")
    except subprocess.TimeoutExpired:
        sys.exit("transcribe-voice: audio decoding timed out")
    except Exception as error:
        sys.exit(f"transcribe-voice: {error}")
    if text:
        sys.stdout.buffer.write((text + "\n").encode("utf-8"))


if __name__ == "__main__":
    main()
