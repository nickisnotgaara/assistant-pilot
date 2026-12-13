"""Seed the local working catalogue once. Keep earlier activity marked as historical."""
import csv
import json
import os
from pathlib import Path
from decimal import Decimal

root = Path(__file__).resolve().parents[1]
workspace = Path(os.environ["PILOT_VOICE_WORKSPACE"])
old = Path(os.environ["PILOT_ARCHIVE_WORKSPACE"]) / "ledger"
target = workspace / "objects.json"
demo = root / "voice-pilot/workspace/objects.json"
if not target.exists() or target.read_bytes() == demo.read_bytes():
    catalog = json.loads((old / "objects.json").read_text())
    rows = {row["id"]: row for row in catalog["objects"]}
    if not rows or len(rows) != len(catalog["objects"]):
        raise ValueError("Invalid property catalogue")
    for row in rows.values():
        row["history"] = {"agreements": [], "expenses": [], "documents": []}
        folder = old / "docs" / row["id"]
        if folder.is_dir() and folder.resolve().parent == (old / "docs").resolve():
            for doc in folder.glob("*"):
                if doc.is_file() and not doc.is_symlink():
                    row["history"]["documents"].append({"name": doc.name, "size": doc.stat().st_size})
    if (old / "agreements.jsonl").exists():
        for line in (old / "agreements.jsonl").read_text().splitlines():
            item = json.loads(line)
            if item.get("object") in rows and item.get("status") != "superseded":
                rows[item["object"]]["history"]["agreements"].append({
                    key: item.get(key) for key in ("id", "who", "what", "due", "status", "source")
                })
    if (old / "expenses.csv").exists():
        with (old / "expenses.csv").open(newline="") as f:
            for item in csv.DictReader(f):
                if item["object"] in rows:
                    amount = Decimal(item.pop("amount")) * 100
                    if amount != int(amount):
                        raise ValueError("Invalid historical amount")
                    rows[item["object"]]["history"]["expenses"].append(dict(item, amountKopecks=int(amount)))
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(target)
