import asyncio
import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone


def normalize(value):
    value = unicodedata.normalize("NFKC", value).casefold().replace("ё", "е")
    if re.fullmatch(r"[\d ()+-]+", value):
        number = re.sub(r"\D", "", value)
        return "7" + number[1:] if number.startswith("89") and len(number) == 11 else number
    return " ".join(re.findall(r"\w+", value))


@dataclass
class Contact:
    id: str
    name: str
    target: object
    aliases: tuple = ()
    phone: str = ""
    username: str = ""

    def label(self):
        parts = [self.name, f"@{self.username}" if self.username else "", f"+{self.phone}" if self.phone else ""]
        return " · ".join("".join(c for c in part if unicodedata.category(c)[0] != "C").strip()[:90]
                          for part in parts if part)[:160]

    def score(self, query):
        keys = [normalize(s) for s in (self.name, *self.aliases, self.username, self.phone) if s]
        if query in keys:
            return 0
        words = query.split()
        if any(query in key or (len(words) > 1 and all(word in key.split() for word in words)) for key in keys):
            return 1
        return 2


class Bridge:
    def __init__(self, channel, account, contacts, send, online, plain_text=None):
        self.channel = channel
        self.channel_id = f"direct:{channel}:{account}"
        self.contacts = contacts
        self.send = send
        self.online = online
        self.plain_text = plain_text

    async def request(self, request):
        op = request["op"]
        if not self.online():
            return {"error": "offline"}
        if op == "status":
            return {"online": True, "channelId": self.channel_id}
        if op != "search" and request.get("channelId") != self.channel_id:
            return {"error": "stale"}
        people = {person.id: person for person in await self.contacts()}
        route = {"channelId": self.channel_id, "chatType": self.channel}
        if op == "search":
            query = normalize(request["query"])
            if not query:
                return {"error": "query"}
            matches = sorted(((p.score(query), p) for p in people.values()), key=lambda item: item[0])
            matches = [(score, p) for score, p in matches if score < 2]
            return {"items": [{**route, "chatId": p.id, "label": p.label(), "exact": score == 0}
                              for score, p in matches[:15]], "partial": len(matches) > 15, "untrusted": True}
        person = people.get(request["chatId"])
        if not person:
            return {"error": "stale"}
        if self.plain_text and not self.plain_text(request["text"]):
            return {"error": "format"}
        if op == "resolve":
            return {"label": person.label()}
        if op != "send" or request["snapshot"] != person.label():
            return {"error": "stale"}
        if not self.online():
            return {"error": "offline"}
        message_id = await self.send(person.target, request["text"])
        if not message_id:
            return {"error": "uncertain"}
        return {"reference": str(message_id)}

    async def handle(self, reader, writer):
        try:
            try:
                data = json.loads(await asyncio.wait_for(reader.readline(), 5))
                result = await self.request(data)
            except Exception:
                result = {"error": "provider"}
            writer.write(json.dumps(result).encode() + b"\n")
            await writer.drain()
        finally:
            writer.close()

    async def serve(self, folder, disconnected):
        path = folder / "client.sock"
        path.unlink(missing_ok=True)
        async with await asyncio.start_unix_server(self.handle, path):
            try:
                await disconnected
            finally:
                path.unlink(missing_ok=True)

    def record(self, folder, chat_id, message_id, timestamp, name, text, outgoing):
        if not text or not message_id or not (folder / "inbox").exists():
            return
        journal = folder.parents[1] / "workspace/ledger/inbox.jsonl"
        journal.parent.mkdir(parents=True, exist_ok=True)
        if timestamp > 10_000_000_000:
            timestamp /= 1000
        row = {
            "channel_id": self.channel_id, "chat_type": self.channel, "chat_id": str(chat_id),
            "id": str(message_id), "date": datetime.fromtimestamp(timestamp, timezone.utc).isoformat(),
            "chat": name, "sender": name, "is_out": outgoing, "type": "text", "text": text,
            "source": f"direct:{self.channel}:{chat_id}#{message_id}",
        }
        with journal.open("ab") as stream:
            stream.write((json.dumps(row, ensure_ascii=False) + "\n").encode())
