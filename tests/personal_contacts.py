"""Run the real local protocol with offline address books for check-capabilities.mjs."""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/messengers"))
from bridge import Bridge, Contact

root = Path(sys.argv[1])


async def contacts():
    name = "Другой контакт" if (root / "renamed").exists() else "Душа моя ❤️"
    return [Contact("42", name, "42"), Contact("43", "Саша", "43"), Contact("44", "Саша", "44")]


async def main():
    servers = []
    for channel in ("telegram", "whatsapp", "max"):
        async def send(target, text, channel=channel):
            return f"{channel}-{target}-{text}"

        folder = root / channel
        folder.mkdir()
        bridge = Bridge(channel, "11", contacts, send, lambda folder=folder: not (folder / "offline").exists())
        servers.append(await asyncio.start_unix_server(bridge.handle, folder / "client.sock"))
    print("ready", flush=True)
    await asyncio.Future()


asyncio.run(main())
