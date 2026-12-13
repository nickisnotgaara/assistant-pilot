"""Exercise the three installed SDK adapters offline, without opening a personal session."""
import asyncio
import json
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock, patch

from neonize.events import ConnectedEv, MessageEv, OfflineSyncCompletedEv
from neonize.proto import Neonize_pb2 as wa
from pymax.types.domain.chat import Chat
from pymax.types.domain.message import Message
from pymax.types.domain.user import User
from telethon.tl import types

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/messengers"))
import client
from bridge import Bridge


class DirectClients(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.folder = self.root / "direct" / "account"
        self.folder.mkdir(parents=True)
        self.journal = self.root / "workspace/ledger/inbox.jsonl"

    async def exercise(self, channel, emit, query, peer):
        async def serve(bridge, folder, disconnected):
            try:
                route = {"chatId": peer, "channelId": f"direct:{channel}:11"}
                self.assertTrue((await bridge.request({"op": "status"}))["online"])
                await emit()
                self.assertFalse(self.journal.exists())
                (folder / "inbox").touch()
                await emit()
                rows = [json.loads(line) for line in self.journal.read_text().splitlines()]
                self.assertEqual([(r["chat_id"], r["text"], r["is_out"]) for r in rows], [(peer, "Привет!", False)])
                self.assertEqual(rows[0]["channel_id"], route["channelId"])
                matches = await bridge.request({"op": "search", "query": query})
                self.assertEqual([m["chatId"] for m in matches["items"]], [peer])
                req = {**route, "text": "Верну 420 USD завтра"}
                resolved = await bridge.request({"op": "resolve", **req})
                self.assertEqual(resolved["label"], matches["items"][0]["label"])
                receipt = await bridge.request({"op": "send", "snapshot": resolved["label"], **req})
                self.assertEqual(receipt, {"reference": "123"})
            finally:
                if asyncio.iscoroutine(disconnected):
                    disconnected.close()

        with patch.object(Bridge, "serve", serve):
            await asyncio.wait_for(client.clients[channel](self.folder, False), 5)

    async def test_telegram(self):
        (self.folder / "app.json").write_text('[1,"test"]')
        peer = types.User(id=42, first_name="Анна", last_name="Иванова", username="anna", phone="79990001122")
        async def dialogs(limit):
            yield NS(is_user=True, entity=peer, id=peer.id)
        sdk = AsyncMock(return_value=NS(users=[peer, types.User(id=1, bot=True, first_name="Анна")]))
        sdk.is_connected = Mock(return_value=True)
        sdk.get_me.return_value = types.User(id=11, is_self=True)
        sdk.iter_dialogs = dialogs
        sdk.on = Mock(side_effect=lambda _: lambda f: setattr(sdk, "receive", f))
        sdk.send_message.return_value = NS(id=123, chat_id=42)
        async def emit():
            for private in (False, True):
                await sdk.receive(NS(is_private=private, raw_text="Привет!", id=1, out=False,
                                     date=datetime.now(timezone.utc), message=NS(media=None),
                                     get_chat=AsyncMock(return_value=peer)))
        with patch("telethon.TelegramClient", return_value=sdk):
            await self.exercise("telegram", emit, "Иванова Анна", "42")
        sdk.send_message.assert_awaited_once_with(peer, "Верну 420 USD завтра", parse_mode=None, link_preview=False)
        sdk.disconnect.assert_awaited_once()

    async def test_whatsapp_login_finishes_sync_before_switching(self):
        callbacks = {}
        stopped = threading.Event()
        def connect():
            callbacks[ConnectedEv](None, None)
            callbacks[OfflineSyncCompletedEv](None, None)
            stopped.wait(6)
        sdk = Mock(is_logged_in=True, is_connected=True, connect=connect, stop=stopped.set)
        sdk.event.side_effect = lambda ev: lambda f: callbacks.update({ev: f})
        sdk.get_me.return_value = wa.Device(JID=wa.JID(User="11"))
        with patch("neonize.client.NewClient", return_value=sdk):
            self.assertEqual(await asyncio.wait_for(client.whatsapp(self.folder, True, Mock()), 5), "11")
        self.assertTrue(stopped.is_set())

    async def test_whatsapp(self):
        jid = wa.JID(User="79990001122", Server="s.whatsapp.net")
        callbacks = {}
        stop = threading.Event()
        def connect():
            callbacks[ConnectedEv](None, None)
            stop.wait(6)
        sdk = Mock(is_logged_in=True, is_connected=True, connect=connect, stop=stop.set)
        sdk.event.side_effect = lambda ev: lambda f: callbacks.update({ev: f})
        sdk.get_me.return_value = wa.Device(JID=wa.JID(User="11"))
        sdk.contact.get_all_contacts.return_value = [wa.Contact(JID=jid, Info=wa.ContactInfo(PushName="Алексей"))]
        sdk.send_message.return_value = wa.SendResponse(ID="123", Chat=jid)
        async def emit():
            for group in (True, False):
                message = MessageEv()
                message.Info.MessageSource.Chat.CopyFrom(jid)
                message.Info.MessageSource.IsGroup = group
                message.Info.ID = "1"
                message.Info.Timestamp = int(time.time())
                message.Message.extendedTextMessage.text = "Привет!"
                callbacks[MessageEv](sdk, message)
        with patch("neonize.client.NewClient", return_value=sdk):
            await self.exercise("whatsapp", emit, "8 (999) 000-11-22", jid.User)
        sdk.send_message.assert_called_once_with(jid, "Верну 420 USD завтра")
        self.assertTrue(stop.is_set())

    async def test_max(self):
        peer = User(id=42, names=[{"name": "Душа моя ❤️"}])
        dialog = Chat(id=33, type="DIALOG", status="ACTIVE", owner=11, participants={11: 1, 42: 1})
        sdk = NS(me=NS(contact=User(id=11)), contacts=[peer], chats=[dialog], is_connected=True,
                 connect=AsyncMock(), close=AsyncMock(), get_chat_id=Mock(return_value=33),
                 get_chat=AsyncMock(return_value=dialog), get_user=AsyncMock(return_value=peer),
                 send_message=AsyncMock(return_value=NS(id=123, chat_id=33)))
        sdk.on_message = lambda: lambda f: setattr(sdk, "receive", f)
        async def emit():
            await sdk.receive(Message(id=1, type="USER", chat_id=33, sender=42,
                                      time=int(time.time()*1000), text="Привет!"), sdk)
        with patch("pymax.WebClient", return_value=sdk):
            await self.exercise("max", emit, "душа моя", "42")
        sdk.send_message.assert_awaited_once_with(33, "Верну 420 USD завтра")
        sdk.close.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
