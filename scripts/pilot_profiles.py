"""Build separate Telegram agents and empty workspaces for additional users."""
from pathlib import Path
import re
import shutil


def configure_profiles(config, state, owner, members, owner_access=True):
    if not members:
        return
    ids = ([owner] if owner_access else []) + members
    if len(set(ids)) != len(ids) or any(not re.fullmatch(r"[1-9][0-9]+", uid) for uid in ids):
        raise ValueError("Telegram IDs must be distinct and numeric")
    config["channels"]["telegram"]["allowFrom"] = ids
    config["session"] = {"dmScope": "per-channel-peer"}
    agents = config["agents"]
    agents["ownership"] = "explicit"
    agents["defaults"]["systemAgent"] = {"agentId": "main"}
    agents["defaults"]["authInheritance"] = {"agentId": "main"}
    agents["entries"] = {"main": {"workspace": str(state / "workspace")}}
    config["talk"] = {"agentId": "main"}
    config["bindings"] = []
    for uid in members:
        root = state / "profiles" / uid
        workspace = root / "workspace"
        workspace.mkdir(parents=True, exist_ok=True)
        (root / "direct").mkdir(exist_ok=True)
        catalog = workspace / "objects.json"
        if not catalog.exists():
            catalog.write_text('{"objects":[]}\n')
        prompt = Path(__file__).resolve().parents[1] / "voice-pilot/workspace/APPROVAL-AGENTS.md"
        shutil.copyfile(prompt, workspace / "AGENTS.md")
        agent = f"tg-{uid}"
        agents["entries"][agent] = {"workspace": str(workspace)}
        config["bindings"].append({
            "agentId": agent, "match": {"channel": "telegram", "peer": {"kind": "direct", "id": uid}},
        })
    config["bindings"].append({"agentId": "main", "match": {"channel": "telegram", "accountId": "*"}})
