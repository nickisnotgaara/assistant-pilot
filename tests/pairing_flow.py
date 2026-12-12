"""Offline Mini App integration. Run with .pilot/direct/venv/bin/python tests/pairing_flow.py."""
import asyncio
import hmac
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/messengers"))
import pairing


def init_data(uid=11, age=0):
    values = {"user": json.dumps({"id": uid}), "auth_date": str(int(time.time()) - age), "query_id": "abc"}
    message = "\n".join(f"{k}={v}" for k, v in sorted(values.items()))
    values["hash"] = hmac.digest(b"test", message.encode(), "sha256").hex()
    return urlencode(values)


class TestPairing(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.calls = []
        self.fail_once = False

        async def service(channel, *args):
            self.calls.append((channel, args))
            if self.fail_once and args[0] == "enable":
                self.fail_once = False
                raise RuntimeError("Failed to start")

        async def account(folder):
            if (folder / "identity").exists():
                return (folder / "identity").read_text()

        async def login(folder, login, flow):
            await flow.show_qr("offline")
            if await flow.get_password() != "test":
                raise ValueError("Login failed")
            (folder / "identity").write_text("22222")
            return "22222"

        self.enterContext(patch.multiple(pairing, ROOT=self.root, clients={"max": login},
                                         service=service, account=account))
        self.active = self.root / "max"
        self.active.mkdir()
        (self.active / "identity").write_text("11111")
        self.client = TestClient(TestServer(pairing.application("11", b"test")))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def call(self, op, status=200, **details):
        response = await self.client.post("/messengers", json={"initData": init_data(), "op": op, **details})
        self.assertEqual(response.status, status)
        if status == 200:
            return await response.json()

    async def test_owner_and_expiry(self):
        for data in ("", "invalid", init_data(12), init_data(age=601), init_data().replace("abc", "xyz")):
            await self.call("disconnect", 403, initData=data, channel="max", inbox=False)
        self.assertEqual(self.calls, [])
        self.assertEqual((await self.call("list"))["items"][0]["account"], "•••1111")

    async def login(self):
        job = await self.call("start", channel="max", inbox=True)
        self.assertEqual((await self.call("status", id=job["id"]))["step"], "password")
        await self.call("activate", 409, id=job["id"])
        await self.call("password", id=job["id"], password="test")
        state = await self.call("status", id=job["id"])
        self.assertEqual(state["step"], "confirm")
        self.assertNotIn("test", str(state))
        self.assertEqual((self.active / "identity").read_text(), "11111")
        return job["id"]

    async def test_switch_cancel_and_disconnect(self):
        first = await self.login()
        await self.call("cancel", id=first)
        second = await self.login()
        await self.call("activate", 409, id=first)
        self.assertEqual(self.calls, [])
        self.assertEqual((await self.call("activate", id=second))["step"], "connected")
        await self.call("activate", 409, id=second)
        self.assertEqual((self.active / "identity").read_text(), "22222")
        self.assertTrue((self.active / "inbox").exists())
        await self.call("inbox", channel="max", inbox=False)
        self.assertFalse((self.active / "inbox").exists())
        await self.call("disconnect", channel="max", inbox=False)
        self.assertFalse(self.active.exists())

    async def test_restore_previous_account(self):
        job = await self.login()
        self.fail_once = True
        self.assertEqual((await self.call("activate", id=job))["step"], "failed")
        self.assertEqual((self.active / "identity").read_text(), "11111")
        self.assertEqual(self.calls[-1], ("max", ("enable", "--now")))


if __name__ == "__main__":
    unittest.main()
