#!/usr/bin/env python3
"""Read the Mail.ru inbox or move one approved inbox UID to the archive."""

import base64
import imaplib
import json
import os
import quopri
import re
import ssl
import sys
from contextlib import suppress
from email import policy
from email.parser import BytesHeaderParser

HEADER_FIELDS = "HEADER.FIELDS (FROM SUBJECT DATE CONTENT-TYPE CONTENT-DISPOSITION CONTENT-TRANSFER-ENCODING)"
MIME_FIELDS = ("Content-Type", "Content-Disposition", "Content-Transfer-Encoding")
LIST_RESPONSE = re.compile(rb'\(([^)]*)\) (?:NIL|"(?:\\.|[^"\\])*") (.+)', re.IGNORECASE)
FETCH_UID = re.compile(rb"(?:\(| )UID ([0-9]+)(?=[ )]|$)", re.IGNORECASE)
MAX_UID = (1 << 32) - 1


def checked(response):
    status, data = response
    if status != "OK":
        raise ValueError("IMAP command failed")
    return data


def uid_number(value):
    if not re.fullmatch(rb"[1-9][0-9]{0,9}", value) or int(value) > MAX_UID:
        raise ValueError("invalid IMAP number")
    return int(value)


def select_inbox(client, readonly):
    checked(client.select("INBOX", readonly=readonly))
    _, [validity] = client.response("UIDVALIDITY")
    return uid_number(validity)


def search_uids(client, *criteria):
    [matches] = checked(client.uid("SEARCH", None, *criteria))
    return [uid_number(value) for value in matches.split()]


def peek(client, uid, section, limit):
    parts = checked(client.uid("FETCH", str(uid), f"(UID BODY.PEEK[{section}]<0.{limit}>)"))
    for index, part in enumerate(parts):
        if not isinstance(part, tuple):
            continue
        prefix, literal = part
        trailer = parts[index + 1] if index + 1 < len(parts) else None
        if isinstance(trailer, bytes) and trailer.startswith((b" ", b")")):
            prefix += trailer
        match = FETCH_UID.search(prefix)
        if match and match[1] == str(uid).encode("ascii") and len(literal) <= limit:
            return literal
    return None


def snippet(client, uid, headers):
    if headers.defects or headers.get_content_type() != "text/plain":
        return None
    for field in MIME_FIELDS:
        values = headers.get_all(field, [])
        if len(values) > 1 or any(value.defects for value in values):
            return None
    if headers.get_content_disposition() not in (None, "inline") or headers.get_filename() is not None:
        return None
    encoding = str(headers.get("Content-Transfer-Encoding", "7bit")).strip().lower()
    if encoding not in {"7bit", "8bit", "quoted-printable", "base64"}:
        return None
    body = peek(client, uid, "TEXT", 1024)
    if not body:
        return None
    try:
        if encoding == "base64":
            body = b"".join(body.split())
            body = base64.b64decode(body[:len(body) // 4 * 4], validate=True)
        elif encoding == "quoted-printable":
            body = quopri.decodestring(body)
        text = body.decode(headers.get_content_charset() or "utf-8", errors="replace")
    except (ValueError, LookupError):
        return None
    return " ".join(text.split())[:240] or None


def inbox(client):
    validity = select_inbox(client, readonly=True)
    messages = []
    for uid in sorted(search_uids(client, "ALL"), reverse=True)[:15]:
        raw_headers = peek(client, uid, HEADER_FIELDS, 8192)
        if raw_headers is None:
            continue
        headers = BytesHeaderParser(policy=policy.default).parsebytes(raw_headers)
        messages.append({
            "uid": uid,
            "uidValidity": validity,
            "sender": str(headers.get("From", "")),
            "subject": str(headers.get("Subject", "")),
            "date": str(headers.get("Date", "")),
            "snippet": snippet(client, uid, headers) if raw_headers.endswith(b"\r\n\r\n") else None,
        })
    return messages


def env(name):
    value = os.environ[name]
    if not value or re.search(r"[\x00-\x1f\x7f]", value):
        raise ValueError("invalid mail configuration")
    return value


def quote(value):
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def mailbox(folder):
    def encode(match):
        text = match[0]
        if text == "&":
            return "&-"
        encoded = base64.b64encode(text.encode("utf-16-be")).decode("ascii")
        return "&" + encoded.rstrip("=").replace("/", ",") + "-"

    # IMAP uses modified UTF-7 for mailbox names without UTF8=ACCEPT.
    return re.sub(r"[^ -~]+|&", encode, folder)


def archive_folder():
    folder = env("PILOT_MAIL_ARCHIVE_FOLDER")
    leaf = re.split(r"[./]", folder.strip().casefold())[-1]
    if "*" in folder or "%" in folder or leaf in {
        "", "inbox", "trash", "deleted items", "deleted messages", "корзина", "удаленные", "удалённые",
    }:
        raise ValueError("invalid archive folder")
    return mailbox(folder)


def require_existing_folder(client, folder, capabilities):
    pattern = quote(folder)
    if b"SPECIAL-USE" in capabilities:
        pattern += " RETURN (SPECIAL-USE)"
    exact = {folder.encode("ascii"), quote(folder).encode("ascii")}
    for row in checked(client.list('""', pattern)):
        line, literal = row if isinstance(row, tuple) else (row, None)
        match = LIST_RESPONSE.fullmatch(line) if isinstance(line, bytes) else None
        if not match:
            continue
        if match[2] in exact or (match[2].startswith(b"{") and literal == folder.encode("ascii")):
            flags = set(match[1].upper().split())
            if not flags & {b"\\NOSELECT", b"\\NONEXISTENT", b"\\TRASH"}:
                return
            break
    raise ValueError("archive folder is missing or unsuitable")


def archive_request():
    raw = sys.stdin.buffer.read(1025)
    if len(raw) > 1024:
        raise ValueError("archive input too long")
    pairs = json.loads(raw, object_pairs_hook=tuple)
    if not isinstance(pairs, tuple) or len(pairs) != 2:
        raise ValueError("expected exactly uid and uidValidity")
    request = dict(pairs)
    if request.keys() != {"uid", "uidValidity"} or any(
        type(value) is not int or not 1 <= value <= MAX_UID for value in request.values()
    ):
        raise ValueError("invalid archive request")
    return request["uid"], request["uidValidity"]


def archive(client, folder, uid, validity):
    capabilities = b" ".join(checked(client.capability())).upper().split()
    if b"MOVE" not in capabilities:
        raise ValueError("MOVE is not supported")
    require_existing_folder(client, folder, capabilities)
    if select_inbox(client, readonly=False) != validity:
        raise ValueError("UIDVALIDITY changed")
    if search_uids(client, "UID", str(uid)) != [uid]:
        raise ValueError("UID is absent from INBOX")
    checked(client.uid("MOVE", str(uid), quote(folder)))
    return {"reference": f"mailru:INBOX:{validity}:{uid}"}


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {"inbox", "archive"}:
        print("Usage: python3 scripts/pilot-mail.py inbox|archive", file=sys.stderr)
        return 2
    command = sys.argv[1]
    try:
        if command == "archive":
            uid, validity = archive_request()
            folder = archive_folder()
        user = env("PILOT_MAIL_USER")
        password = env("PILOT_MAIL_PASSWORD")
        client = imaplib.IMAP4_SSL(
            "imap.mail.ru", 993, ssl_context=ssl.create_default_context(), timeout=10,
        )
        try:
            checked(client.login(quote(user), password))
            result = inbox(client) if command == "inbox" else archive(client, folder, uid, validity)
        finally:
            # CLOSE can expunge messages; LOGOUT does not.
            with suppress(imaplib.IMAP4.error, OSError):
                client.logout()
        sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    except Exception:
        # Exceptions from IMAP can contain server text or login data.
        print(f"pilot-mail: {command} failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
