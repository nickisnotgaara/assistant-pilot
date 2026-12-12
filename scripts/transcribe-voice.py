#!/usr/bin/env python3
"""Transcribe one local voice note with the cached multilingual Whisper model."""

import os
import stat
import subprocess
import sys
from pathlib import Path

SAMPLE_RATE = 16_000
MAX_SECONDS = 120
MODEL = "medium"

# ffmpeg post-processing before the model: trim leading silence, raise quiet
# recordings to roughly -18 dBFS, and resample to the model's 16 kHz mono input.
PREPROCESS = (
    "silenceremove=start_periods=1:start_duration=0.1:start_silence=0.01,"
    "loudnorm=I=-18:TP=-2:LRA=11,"
    f"aresample={SAMPLE_RATE},asetpts=N/SR/TB"
)


def model_dir(name: str = MODEL) -> Path:
    from faster_whisper.utils import download_model

    cached = Path(download_model(name, local_files_only=True))
    if not (cached / "tokenizer.json").is_file():
        raise ValueError(f"cached Whisper {name} model is missing tokenizer.json")
    return cached


def duration_seconds(path: str) -> float:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(Path(path).resolve())],
        capture_output=True, text=True, timeout=10, check=True,
    )
    return float(probe.stdout.strip())


def decode_pcm(path: str) -> bytes:
    if duration_seconds(path) > MAX_SECONDS:
        raise ValueError(f"audio exceeds {MAX_SECONDS} seconds")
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
                "-af", PREPROCESS, "-ac", "1",
                "-t", f"{MAX_SECONDS}.01", "-f", "s16le", "pipe:1",
            ],
            pass_fds=(fd,), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            check=True, timeout=20,
        ).stdout
    if not pcm:
        return pcm
    if len(pcm) > MAX_SECONDS * SAMPLE_RATE * 2:
        raise ValueError(f"audio exceeds {MAX_SECONDS} seconds")
    return pcm


def transcribe(pcm: bytes) -> str:
    if not pcm:
        return ""
    import numpy as np
    from faster_whisper import WhisperModel

    model = WhisperModel(str(model_dir()), device="cpu", compute_type="int8", local_files_only=True)
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    segments, info = model.transcribe(audio, task="transcribe", vad_filter=True)
    # Short Russian notes can be misclassified as another Slavic language.
    if info.language not in ("ru", "en") and info.language_probability < 0.5 and info.all_language_probs:
        scores = dict(info.all_language_probs)
        slavic = sum(scores.get(code, 0) for code in ("ru", "uk", "be", "cs", "sk", "pl", "bg"))
        language = "ru" if slavic >= scores.get("en", 0) else "en"
        segments, _ = model.transcribe(audio, language=language, task="transcribe", vad_filter=True)
    return " ".join(segment.text.strip() for segment in segments).strip()


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 scripts/transcribe-voice.py <local-audio-path>")
    try:
        text = transcribe(decode_pcm(sys.argv[1]))
    except (subprocess.CalledProcessError, ValueError):
        sys.exit("transcribe-voice: unsupported or invalid audio")
    except subprocess.TimeoutExpired:
        sys.exit("transcribe-voice: audio decoding timed out")
    except Exception as error:
        sys.exit(f"transcribe-voice: {error}")
    if text:
        sys.stdout.buffer.write((text + "\n").encode("utf-8"))


if __name__ == "__main__":
    main()
