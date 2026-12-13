import argparse
import asyncio
import json
import os
from getpass import getpass
from pathlib import Path

from bridge import Bridge, Contact


async def telegram(folder, login, pairing=None):
    from telethon import TelegramClient, errors, events, functions, types, utils

    settings = folder / "app.json"
    if login and not settings.exists():
        api_id = int(input("Telegram api_id (my.telegram.org): "))
        api_hash = getpass("Telegram api_hash: ").strip()
        if len(api_hash) != 32:
            raise ValueError("Проверь api_hash")
        settings.write_text(json.dumps([api_id, api_hash]))
    client = TelegramClient(str(folder / "account"), *json.loads(settings.read_text()))
    try:
        if pairing:
            await client.connect()
            qr = await client.qr_login()
            while True:
                await pairing.show_qr(qr.url)
                try:
                    await qr.wait()
                    break
                except asyncio.TimeoutError:
                    await qr.recreate()
                except errors.SessionPasswordNeededError:
                    await client.sign_in(password=await pairing.get_password())
                    break
        elif login:
            await client.start(phone=lambda: input("Телефон Telegram (+...): ").strip(),
                               code_callback=lambda: getpass("Код из Telegram: ").strip())
        else:
            await client.connect()
        me = await client.get_me()
        if not me or me.bot:
            raise RuntimeError("Нужна авторизация личного аккаунта Telegram")
        if login:
            return str(me.id)

        async def contacts():
            result = await client(functions.contacts.GetContactsRequest(hash=0))
            users = {u.id: u for u in result.users}
            async for dialog in client.iter_dialogs(limit=100):
                if dialog.is_user:
                    users.setdefault(dialog.id, dialog.entity)
            return [Contact(str(u.id), utils.get_display_name(u) or str(u.id), u,
                            phone=u.phone or "", username=u.username or "")
                    for u in users.values() if isinstance(u, types.User)
                    and not (u.bot or u.deleted or u.is_self)]

        async def send(user, text):
            msg = await client.send_message(user, text, parse_mode=None, link_preview=False)
            return msg.id if msg.chat_id == user.id else None

        bridge = Bridge("telegram", me.id, contacts, send, client.is_connected)

        @client.on(events.NewMessage)
        async def receive(event):
            if event.is_private and event.raw_text and (not event.message.media or event.message.web_preview):
                user = await event.get_chat()
                if isinstance(user, types.User) and not (user.bot or user.is_self):
                    bridge.record(folder, user.id, event.id, event.date.timestamp(),
                                  utils.get_display_name(user), event.raw_text, event.out)

        await bridge.serve(folder, client.disconnected)
    finally:
        await client.disconnect()


async def whatsapp(folder, login, pairing=None):
    from neonize.client import NewClient
    from neonize.events import ConnectedEv, MessageEv, OfflineSyncCompletedEv
    from neonize.exc import GetJIDFromStoreError

    client = NewClient(str(folder / "whatsapp.db"))
    loop = asyncio.get_running_loop()
    ready = asyncio.Event()
    bridge = None

    @client.event(ConnectedEv)
    def connected(_, event):
        loop.call_soon_threadsafe(ready.set)

    if login:
        synced = asyncio.Event()

        @client.event(OfflineSyncCompletedEv)
        def sync_completed(_, event):
            loop.call_soon_threadsafe(synced.set)

    if pairing:
        @client.event.qr
        def display(_, qr):
            asyncio.run_coroutine_threadsafe(pairing.show_qr(qr.decode()), loop)
    elif not login:
        @client.event.qr
        def expired(_, qr):
            loop.call_soon_threadsafe(client.stop)

    def phone_id(jid):
        if jid.Server == "lid":
            try:
                jid = client.get_pn_from_lid(jid)
            except GetJIDFromStoreError:
                return None
        if jid.Server == "s.whatsapp.net" and jid.User.isdigit():
            return jid

    def read_contacts():
        result = []
        for entry in client.contact.get_all_contacts():
            info = entry.Info
            jid = phone_id(entry.JID)
            if jid:
                name = info.FullName or info.FirstName or info.BusinessName or info.PushName or jid.User
                result.append(Contact(jid.User, name, jid, phone=jid.User))
        return result

    async def contacts():
        return await asyncio.to_thread(read_contacts)

    async def send(jid, text):
        response = await asyncio.to_thread(client.send_message, jid, text)
        if response.Chat.User:
            recipient = phone_id(response.Chat)
            if not recipient or recipient.User != jid.User:
                return None
        return response.ID

    @client.event(MessageEv)
    def receive(_, event):
        src = event.Info.MessageSource
        text = event.Message.conversation or event.Message.extendedTextMessage.text
        if not bridge or src.IsGroup or not text:
            return
        jid = phone_id(src.Chat)
        if jid:
            bridge.record(folder, jid.User, event.Info.ID, event.Info.Timestamp,
                          jid.User if src.IsFromMe else event.Info.Pushname, text, src.IsFromMe)

    connection = asyncio.create_task(asyncio.to_thread(client.connect))
    wait = asyncio.create_task(ready.wait())
    try:
        await asyncio.wait([connection, wait], return_when=asyncio.FIRST_COMPLETED, timeout=180)
        if connection.done():
            await connection
        if login and ready.is_set() and not synced.is_set():
            try:
                await asyncio.wait_for(synced.wait(), 15)
            except TimeoutError:
                if not client.is_connected or not client.is_logged_in:
                    raise
        if not ready.is_set() or not client.is_logged_in or not client.is_connected:
            raise RuntimeError("Проверь привязку устройства WhatsApp")
        account = client.get_me().JID.User
        if not account:
            raise RuntimeError("WhatsApp не подтвердил аккаунт")
        if login:
            return account
        bridge = Bridge("whatsapp", account, contacts, send, lambda: client.is_connected and client.is_logged_in)
        await bridge.serve(folder, connection)
    finally:
        wait.cancel()
        client.stop()
        await connection


async def max_client(folder, login, pairing=None):
    from pymax import ExtraConfig, QrAuthFlow, SyncOverrides, WebClient
    from pymax.formatting.markdown import Formatter

    class LoginRequired:
        async def show_qr(self, qr_url):
            raise RuntimeError("Авторизуй MAX заново")

    config = ExtraConfig(telemetry=False, relogin=False, reconnect=False, log_level="ERROR",
                         sync=SyncOverrides(contacts_sync=0, chats_sync=0))
    client = WebClient(work_dir=str(folder), extra_config=config, qr_provider=None if login else LoginRequired(),
                       auth_flow=QrAuthFlow(pairing, pairing) if pairing else None)
    try:
        await client.connect()
        me = client.me.contact.id
        if login:
            return str(me)

        def names(user):
            return [n.name or " ".join(filter(None, (n.first_name, n.last_name))) for n in user.names]

        async def contacts():
            users = {u.id: u for u in client.contacts if u}
            missing = [uid for chat in client.chats or [] if chat.is_dialog
                       for uid in chat.participants if uid != me and uid not in users]
            for i in range(0, len(missing), 50):
                for user in await client.get_users(missing[i:i + 50]):
                    users[user.id] = user
            people = []
            for user in users.values():
                labels = list(filter(None, names(user)))
                if user.id != me and (labels or user.phone):
                    people.append(Contact(str(user.id), labels[0] if labels else str(user.phone), client.get_chat_id(me, user.id),
                                          tuple(labels[1:]), str(user.phone or "")))
            return people

        async def send(chat_id, text):
            message = await client.send_message(chat_id, text)
            return message.id if message.chat_id == chat_id else None

        bridge = Bridge("max", me, contacts, send, lambda: client.is_connected,
                        plain_text=lambda text: Formatter.format_markdown(text)[0] == text)

        @client.on_message()
        async def receive(message, client):
            if not message.text or message.chat_id is None:
                return
            chat = await client.get_chat(message.chat_id)
            if not chat or not chat.is_dialog:
                return
            peer = next((uid for uid in chat.participants if uid != me), None)
            if peer and client.get_chat_id(me, peer) == message.chat_id:
                user = await client.get_user(peer)
                name = next(iter(names(user)), str(peer)) if user else str(peer)
                bridge.record(folder, peer, message.id, message.time, name, message.text, message.sender == me)

        async def wait_closed():
            while client.is_connected:
                await asyncio.sleep(5)

        await bridge.serve(folder, wait_closed())
    finally:
        await client.close()


clients = {"telegram": telegram, "whatsapp": whatsapp, "max": max_client}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", help="channel, or <Telegram ID>-<channel> for a separate profile")
    parser.add_argument("--login", action="store_true")
    args = parser.parse_args()
    uid, _, channel = args.target.partition("-")
    if channel not in clients or (uid and not uid.isdigit()):
        parser.error("use <channel> or <Telegram ID>-<channel>")
    os.umask(0o077)
    state = Path(__file__).resolve().parents[2] / ".pilot"
    folder = state / "profiles" / uid / "direct" / channel if uid else state / "direct" / channel
    folder.mkdir(parents=True, exist_ok=True)
    asyncio.run(clients[args.channel](folder, args.login))
