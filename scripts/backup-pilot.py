"""Daily local snapshot of the owner's catalogue, inbox and approved operations."""
import json
from datetime import datetime, timezone
from pathlib import Path
import shutil
import sqlite3
import tempfile

state = Path(__file__).resolve().parents[1] / ".pilot"
backups = state / "backups"
backups.mkdir(mode=0o700, exist_ok=True)
today = backups / datetime.now(timezone.utc).date().isoformat()
if today.exists():
    raise SystemExit(0)
with tempfile.TemporaryDirectory(dir=backups) as staging:
    dest = Path(staging) / "snapshot"
    dest.mkdir()
    src = sqlite3.connect((state / "approvals.sqlite").as_uri() + "?mode=ro", uri=True)
    backup = sqlite3.connect(dest / "approvals.sqlite")
    src.backup(backup)
    src.close()
    if backup.execute("PRAGMA integrity_check").fetchone() != ("ok",):
        raise ValueError("Backup integrity check failed")
    backup.close()
    catalog = dest / "objects.json"
    shutil.copyfile(state / "workspace/objects.json", catalog)
    if not isinstance(json.loads(catalog.read_text())["objects"], list):
        raise ValueError("Invalid catalogue")
    inbox = state / "workspace/ledger/inbox.jsonl"
    if inbox.exists():
        with inbox.open("rb") as source, (dest / "inbox.jsonl").open("wb") as target:
            for line in source:
                if line.endswith(b"\n"):
                    target.write(line)
    dest.rename(today)
for old in sorted(backups.glob("????-??-??"))[:-14]:
    if old.is_dir() and not old.is_symlink() and (old / "approvals.sqlite").is_file():
        shutil.rmtree(old)
