"""Drive the pilot-mail CLI against mocked Mail.ru IMAP responses."""

import imaplib
import io
import json
import os
import runpy
import ssl
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, call, patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "pilot-mail.py"
ENV = {
    "PILOT_MAIL_USER": "pilot@mail.ru",
    "PILOT_MAIL_PASSWORD": "test secret",
    "PILOT_MAIL_ARCHIVE_FOLDER": "Pilot Archive",
}
REQUEST = b'{"uid":17,"uidValidity":42}'
HEADERS = (
    b"From: Pilot <sender@example.com>\r\n"
    b"Subject: =?utf-8?b?0J/RgNC40LLQtdGC?=\r\n"
    b"Date: Thu, 10 Dec 2026 13:00:00 +0000\r\n"
    b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
)


class PilotMailTest(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock(spec=imaplib.IMAP4_SSL)
        self.client.login.return_value = "OK", [b"logged in"]
        self.client.capability.return_value = "OK", [b"IMAP4rev1 UIDPLUS MOVE"]
        self.client.list.return_value = "OK", [b'(\\HasNoChildren \\Archive) "/" "Pilot Archive"']
        self.client.select.return_value = "OK", [b"1"]
        self.client.response.return_value = "UIDVALIDITY", [b"42"]
        self.client.uid.side_effect = self.imap_uid

    def imap_uid(self, command, *args):
        if command == "SEARCH":
            return "OK", [b"17"]
        if command == "MOVE":
            return "OK", [b"moved"]
        if command == "FETCH":
            uid, fetch = args
            if "BODY.PEEK[TEXT]" in fetch:
                section = b"TEXT"
                data = "Строка один.\r\nСтрока два.".encode("utf-8")
            else:
                section = b"HEADER.FIELDS (FROM SUBJECT DATE CONTENT-TYPE CONTENT-DISPOSITION CONTENT-TRANSFER-ENCODING)"
                data = HEADERS
            prefix = b"1 (BODY[" + section + b"]<0> {%d}" % len(data)
            return "OK", [(prefix, data), b" UID " + uid.encode("ascii") + b")"]
        self.fail(f"unexpected IMAP command: {command}")

    def run_cli(self, command, stdin=b"", env=ENV):
        with (
            io.TextIOWrapper(io.BytesIO(stdin), encoding="utf-8") as source,
            io.TextIOWrapper(io.BytesIO(), encoding="ascii") as output,
            patch.object(sys, "argv", [str(SCRIPT), command]),
            patch.object(sys, "stdin", source),
            patch.object(sys, "stdout", output),
            patch.object(sys, "stderr", io.StringIO()) as errors,
            patch.dict(os.environ, env, clear=True),
            patch.object(imaplib, "IMAP4_SSL", return_value=self.client) as connect,
        ):
            with self.assertRaises(SystemExit) as result:
                runpy.run_path(str(SCRIPT), run_name="__main__")
            return result.exception.code, output.buffer.getvalue(), errors.getvalue(), connect

    def assert_no_mutation(self):
        for method in ("close", "copy", "create", "delete", "expunge", "store"):
            getattr(self.client, method).assert_not_called()
        for command in self.client.uid.call_args_list:
            self.assertIn(command.args[0], {"SEARCH", "FETCH"})

    def test_week_of_mail_uses_existing_password_file_without_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            password = Path(directory) / "mailru.pass"
            password.write_text("existing app password\n")
            code, output, errors, _ = self.run_cli("inbox", b'{"days":7}', {
                "PILOT_MAIL_USER": ENV["PILOT_MAIL_USER"],
                "PILOT_MAIL_PASSWORD_FILE": str(password),
            })
        self.assertEqual((code, errors), (0, ""))
        self.client.login.assert_called_once_with('"pilot@mail.ru"', "existing app password")
        self.assertEqual(self.client.uid.call_args_list[0].args[:3], ("SEARCH", None, "SINCE"))
        self.assertEqual(json.loads(output)["items"][0]["uid"], 17)
        self.assert_no_mutation()

    def test_specific_message_is_read_without_marking_seen(self):
        raw = b"Subject: Invoice\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nConfirmed 15:00"
        self.client.uid.side_effect = [("OK", [(b"1 (UID 17 BODY[]<0> {75}", raw), b")"])]
        code, output, errors, _ = self.run_cli("inbox", b'{"uid":17}')
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(json.loads(output)["body"], "Confirmed 15:00")
        self.client.uid.assert_called_once_with("FETCH", "17", "(UID BODY.PEEK[]<0.262144>)")
        self.assert_no_mutation()

    def test_send_addresses_only_the_approved_recipient(self):
        with patch("smtplib.SMTP_SSL") as smtp:
            client = smtp.return_value.__enter__.return_value
            client.send_message.return_value = {}
            code, _, errors, _ = self.run_cli("send", b'{"to":"test@example.org","subject":"Test","text":"Hello"}')
            self.assertEqual((code, errors), (0, ""))
            self.assertEqual(client.send_message.call_args.kwargs["to_addrs"], ["test@example.org"])
            self.assertEqual(client.send_message.call_args.args[0].get_content().strip(), "Hello")
            code, _, _, _ = self.run_cli("send", b'{"to":"test@example.org,other@example.org","subject":"Test","text":"Hi"}')
            self.assertNotEqual(code, 0)
            client.send_message.assert_called_once()

    def test_inbox_is_readonly_bounded_and_utf8(self):
        def many_messages(command, *args):
            if command == "SEARCH":
                return "OK", [b"1 31 100 5 90 71 30 9 81 32 28 80 7 6 73 41 72"]
            return self.imap_uid(command, *args)

        self.client.uid.side_effect = many_messages
        code, output, errors, connect = self.run_cli("inbox", env={
            name: value for name, value in ENV.items() if name != "PILOT_MAIL_ARCHIVE_FOLDER"
        })
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(connect.call_args.args, ("imap.mail.ru", 993))
        tls = connect.call_args.kwargs["ssl_context"]
        self.assertTrue(tls.check_hostname)
        self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
        self.client.select.assert_called_once_with("INBOX", readonly=True)
        self.client.logout.assert_called_once_with()
        self.assertIn("Привет".encode("utf-8"), output)
        listing = json.loads(output)
        self.assertEqual(listing["nextBeforeUid"], 6)
        messages = listing["items"]
        self.assertEqual([m["uid"] for m in messages], [100, 90, 81, 80, 73, 72, 71, 41, 32, 31, 30, 28, 9, 7, 6])
        self.assertEqual(messages[0], {
            "uid": 100,
            "uidValidity": 42,
            "sender": "Pilot <sender@example.com>",
            "subject": "Привет",
            "date": "Thu, 10 Dec 2026 13:00:00 +0000",
            "snippet": "Строка один. Строка два.",
        })
        fetches = [c.args[2] for c in self.client.uid.call_args_list if c.args[0] == "FETCH"]
        self.assertEqual(len(fetches), 30)
        for fetch in fetches:
            self.assertRegex(fetch, r"^\(UID BODY\.PEEK\[(HEADER\.FIELDS \([^]]+\)|TEXT)\]<0\.(8192|1024)>\)$")
        self.assert_no_mutation()

    def test_attachment_html_multipart_or_incomplete_headers_do_not_read_text(self):
        for content_headers in (
            b"Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\n",
            b"Content-Type: text/plain; name=notes.txt\r\n\r\n",
            b"Content-Type: multipart/mixed; boundary=boundary\r\n\r\n",
            b"Content-Type: text/html\r\n\r\n",
            b"Content-Type: malformed\r\n\r\n",
            b"Content-Type: text/plain\r\n",
        ):
            with self.subTest(content_headers=content_headers):
                self.client.reset_mock()
                self.client.uid.side_effect = [
                    ("OK", [b"17"]),
                    ("OK", [(b"1 (UID 17 BODY[HEADER.FIELDS (CONTENT-TYPE)]<0> {1}", content_headers), b")"]),
                ]
                code, output, errors, _ = self.run_cli("inbox")
                self.assertEqual((code, errors), (0, ""))
                self.assertIsNone(json.loads(output)["items"][0]["snippet"])
                self.assertEqual(len(self.client.uid.call_args_list), 2)
                self.assert_no_mutation()

    def test_archive_moves_only_requested_uid(self):
        code, output, errors, _ = self.run_cli("archive", REQUEST)
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(json.loads(output), {"reference": "mailru:INBOX:42:17"})
        self.client.select.assert_called_once_with("INBOX", readonly=False)
        self.client.list.assert_called_once_with('""', '"Pilot Archive"')
        self.assertEqual(self.client.uid.call_args_list, [
            call("SEARCH", None, "UID", "17"),
            call("MOVE", "17", '"Pilot Archive"'),
        ])
        self.client.logout.assert_called_once_with()
        self.client.close.assert_not_called()
        self.client.expunge.assert_not_called()

    def test_stale_uidvalidity_is_not_moved(self):
        self.client.response.return_value = "UIDVALIDITY", [b"43"]
        self.assert_failed_archive()
        self.client.uid.assert_not_called()

    def test_uid_absent_from_inbox_is_not_moved(self):
        self.client.uid.side_effect = [("OK", [b""])]
        self.assert_failed_archive()
        self.client.uid.assert_called_once_with("SEARCH", None, "UID", "17")

    def test_no_move_capability_fails_without_fallback(self):
        self.client.capability.return_value = "OK", [b"IMAP4rev1 UIDPLUS XMOVE"]
        self.assert_failed_archive()
        self.client.select.assert_not_called()

    def test_missing_or_trash_folder_is_not_moved(self):
        for folders in (
            [None],
            [b'(\\Archive) "/" "Different Archive"'],
            [b'(\\Noselect) "/" "Pilot Archive"'],
            [b'(\\Trash) "/" "Pilot Archive"'],
        ):
            with self.subTest(folders=folders):
                self.client.reset_mock()
                self.client.list.return_value = "OK", folders
                self.assert_failed_archive()
                self.client.select.assert_not_called()

    def test_unicode_folder_and_special_use_lookup(self):
        self.client.capability.return_value = "OK", [b"IMAP4rev1 MOVE SPECIAL-USE"]
        self.client.list.return_value = "OK", [b'(\\Archive) "/" "&BBAEQARFBDgEMg-"']
        code, output, errors, _ = self.run_cli("archive", REQUEST, {
            **ENV, "PILOT_MAIL_ARCHIVE_FOLDER": "Архив",
        })
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(json.loads(output), {"reference": "mailru:INBOX:42:17"})
        self.client.list.assert_called_once_with('""', '"&BBAEQARFBDgEMg-" RETURN (SPECIAL-USE)')
        self.client.uid.assert_called_with("MOVE", "17", '"&BBAEQARFBDgEMg-"')

    def test_invalid_archive_input_never_connects(self):
        for stdin in (
            b'{"uid":true,"uidValidity":42}',
            b'{"uid":17,"uidValidity":42,"folder":"Trash"}',
            b'{"uid":16,"uid":17,"uidValidity":42}',
            b'{"uid":17,"uidValidity":0}',
            b'{"uid":4294967296,"uidValidity":42}',
            b'{"uid":"17","uidValidity":42}',
            REQUEST + REQUEST,
        ):
            with self.subTest(stdin=stdin):
                self.assert_failed_archive(stdin).assert_not_called()

    def test_unsafe_archive_config_never_connects(self):
        for folder in ("Trash", "INBOX", "Корзина", "Pilot/*", 'Pilot\r\nUID MOVE 17 "Trash"'):
            with self.subTest(folder=folder):
                self.assert_failed_archive(env={**ENV, "PILOT_MAIL_ARCHIVE_FOLDER": folder}).assert_not_called()

    def test_server_error_is_not_exposed(self):
        self.client.login.side_effect = imaplib.IMAP4.error("secret test secret from server")
        self.assert_failed_archive()

    def assert_failed_archive(self, stdin=REQUEST, env=ENV):
        code, output, errors, connect = self.run_cli("archive", stdin, env)
        self.assertNotEqual(code, 0)
        self.assertEqual(output, b"")
        self.assertEqual(errors, "pilot-mail: archive failed\n")
        self.assert_no_mutation()
        return connect


if __name__ == "__main__":
    unittest.main()
