import asyncio
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qsl

import qrcode
from aiohttp import web

from client import clients

ROOT = Path(__file__).resolve().parents[2] / ".pilot/direct"
PROFILES = ROOT.parent / "profiles"
PAGE = Path(__file__).with_name("pairing.html")


def webapp_key(token):
    return hmac.new(token.encode(), b"WebAppData", hashlib.sha256).digest()


def authorized(data, users, key):
    if not isinstance(data, str):
        return None
    try:
        fields = dict(parse_qsl(data, strict_parsing=True, max_num_fields=32))
        signature = fields.pop("hash")
        message = "\n".join(f"{k}={v}" for k, v in sorted(fields.items()))
        expected = hmac.new(key, message.encode(), hashlib.sha256).hexdigest()
        uid = str(json.loads(fields["user"])["id"])
        if (hmac.compare_digest(expected, signature)
                and -30 <= time.time() - int(fields["auth_date"]) <= 600 and uid in users):
            return uid
    except (ValueError, KeyError, TypeError):
        pass
    return None


async def service(unit, *args):
    proc = await asyncio.create_subprocess_exec("systemctl", "--user", *args, f"flipper-direct@{unit}.service",
                                                stdout=asyncio.subprocess.DEVNULL)
    if await proc.wait():
        raise RuntimeError("systemd")


async def account(folder):
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(folder / "client.sock"), 1)
        try:
            writer.write(b'{"op":"status"}\n')
            result = json.loads(await asyncio.wait_for(reader.readline(), 2))
            if result.get("online"):
                return result["channelId"].split(":")[-1]
        finally:
            writer.close()
    except (TimeoutError, OSError, ValueError, KeyError):
        return None


def masked(value):
    return f"•••{value[-4:]}" if value else ""


class Pairing:
    def __init__(self, channel, inbox, root, unit):
        self.channel = channel
        self.inbox = inbox
        self.root = root
        self.unit = unit
        self.id = secrets.token_hex(16)
        self.folder = Path(tempfile.mkdtemp(prefix=".pair-", dir=root))
        self.state = {"step": "waiting"}
        self.answer = None
        self.task = asyncio.create_task(self.run())

    async def show_qr(self, value):
        if self.state["step"] not in ("waiting", "qr"):
            return
        image = io.BytesIO()
        qrcode.make(value).save(image, format="PNG")
        self.state = {"step": "qr", "image": base64.b64encode(image.getvalue()).decode()}

    async def ask(self, step):
        self.state = {"step": step}
        self.answer = asyncio.get_running_loop().create_future()
        try:
            return await self.answer
        finally:
            self.answer = None
            self.state = {"step": "waiting"}

    async def get_password(self, hint=None):
        return await self.ask("password")

    async def run(self):
        try:
            async with asyncio.timeout(300):
                if self.channel == "telegram":
                    settings = self.root / "telegram-app.json"
                    previous = self.root / "telegram/app.json"
                    if not settings.exists() and previous.exists():
                        shutil.copyfile(previous, settings)
                    if settings.exists():
                        shutil.copyfile(settings, self.folder / "app.json")
                    else:
                        (self.folder / "app.json").write_text(json.dumps(await self.ask("app")))
                self.identity = await clients[self.channel](self.folder, True, self)
                if not self.identity:
                    raise RuntimeError("Account did not identify itself")
                if self.channel == "telegram":
                    shutil.copyfile(self.folder / "app.json", self.root / "telegram-app.json")
                self.state = {"step": "confirm", "account": masked(self.identity)}
                await asyncio.Future()
        except Exception as error:
            expired = isinstance(error, TimeoutError) or str(error) == "QR authentication expired"
            self.state = {"step": "failed", "reason": "expired" if expired else "login"}
            shutil.rmtree(self.folder, ignore_errors=True)

    async def cancel(self):
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        shutil.rmtree(self.folder, ignore_errors=True)

    async def activate(self):
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        target = self.root / self.channel
        old = self.root / f".previous-{self.channel}"
        if self.inbox:
            (self.folder / "inbox").touch()
        await service(self.unit, "stop")
        if target.exists():
            target.rename(old)
        try:
            self.folder.rename(target)
            await service(self.unit, "enable", "--now")
            async with asyncio.timeout(45):
                while await account(target) != self.identity:
                    await asyncio.sleep(0.5)
        except Exception:
            await service(self.unit, "disable", "--now")
            if target.exists():
                target.rename(self.folder)
            if old.exists():
                old.rename(target)
                await service(self.unit, "enable", "--now")
            raise
        shutil.rmtree(old, ignore_errors=True)


def application(owner, key, members=()):
    users = {owner: ROOT, **{uid: PROFILES / uid / "direct" for uid in members}}

    def unit(uid, channel):
        return channel if uid == owner else f"{uid}-{channel}"

    jobs = {}
    lock = asyncio.Lock()
    app = web.Application(client_max_size=16 * 1024)
    headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
               "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                                          "img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'"}

    async def page(request):
        return web.Response(text=PAGE.read_text(), content_type="text/html", headers=headers)

    async def handle(data, uid):
        root = users[uid]
        job = jobs.get(uid)
        op = data.get("op")
        if op == "list":
            rows = []
            for channel in clients:
                folder = root / channel
                identity = await account(folder)
                rows.append({"channel": channel, "account": masked(identity), "saved": folder.exists(),
                             "inbox": (folder / "inbox").exists()})
            return {"items": rows}
        if op in ("start", "disconnect", "inbox"):
            channel = data.get("channel")
            if channel not in clients or not isinstance(data.get("inbox"), bool):
                raise web.HTTPBadRequest()
            if job:
                await jobs.pop(uid).cancel()
            folder = root / channel
            if op == "disconnect":
                await service(unit(uid, channel), "disable", "--now")
                if folder.exists():
                    shutil.rmtree(folder)
                return {"step": "disconnected"}
            if op == "inbox":
                if not folder.is_dir():
                    raise web.HTTPConflict()
                marker = folder / "inbox"
                if data["inbox"]:
                    marker.touch()
                else:
                    marker.unlink(missing_ok=True)
                return {"step": "updated"}
            job = jobs[uid] = Pairing(channel, data["inbox"], root, unit(uid, channel))
        elif not job or data.get("id") != job.id:
            raise web.HTTPConflict()
        elif op == "cancel":
            await jobs.pop(uid).cancel()
            return {"step": "cancelled"}
        elif op == "activate" and job.state["step"] == "confirm":
            try:
                await job.activate()
            finally:
                await jobs.pop(uid).cancel()
            return {"step": "connected"}
        elif op in ("password", "app") and job.answer and not job.answer.done() and job.state["step"] == op:
            if op == "app":
                if not re.fullmatch(r"[1-9]\d{0,9}", data.get("apiId", "")) or not re.fullmatch(r"[\da-fA-F]{32}", data.get("apiHash", "")):
                    raise web.HTTPBadRequest()
                job.answer.set_result([int(data["apiId"]), data["apiHash"]])
            else:
                password = data.get("password")
                if not isinstance(password, str) or not 0 < len(password) <= 512:
                    raise web.HTTPBadRequest()
                job.answer.set_result(password)
            return {"id": job.id, "step": "waiting"}
        elif op != "status":
            raise web.HTTPConflict()
        return {"id": job.id, **job.state}

    async def api(request):
        if request.content_type != "application/json":
            raise web.HTTPForbidden()
        try:
            data = await request.json()
        except ValueError:
            raise web.HTTPBadRequest()
        if not isinstance(data, dict):
            raise web.HTTPForbidden()
        uid = authorized(data.pop("initData", ""), users, key)
        if uid is None:
            raise web.HTTPForbidden()
        async with lock:
            try:
                return web.json_response(await handle(data, uid), headers=headers)
            except web.HTTPException:
                raise
            except Exception:
                return web.json_response({"step": "failed"}, headers=headers)

    async def close(app):
        for job in jobs.values():
            await job.cancel()

    app.on_cleanup.append(close)
    app.router.add_get("/messengers", page)
    app.router.add_post("/messengers", api)
    return app


if __name__ == "__main__":
    os.umask(0o077)
    token = os.environ.pop("TELEGRAM_BOT_TOKEN")
    key = webapp_key(token)
    del token
    owner = os.environ["PILOT_VOICE_TELEGRAM_ID"]
    members = [uid for uid in os.environ.get("PILOT_VOICE_TELEGRAM_MEMBERS", "").split(",") if uid]
    ids = [owner, *members]
    if len(set(ids)) != len(ids) or any(not re.fullmatch(r"[1-9][0-9]+", uid) for uid in ids):
        raise SystemExit("Telegram IDs must be distinct and numeric")
    for root in {ROOT, *(PROFILES / uid / "direct" for uid in members)}:
        root.mkdir(parents=True, exist_ok=True)
        for folder in root.glob(".pair-*"):
            shutil.rmtree(folder, ignore_errors=True)
    web.run_app(application(owner, key, members), host="127.0.0.1", port=8790, access_log=None)
