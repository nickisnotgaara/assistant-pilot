"""Drive files.download for spreadsheets above the files.export limit."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SCOPE = "https://www.googleapis.com/auth/drive"


class GoogleRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urllib.parse.urlsplit(newurl)
        if url.scheme != "https" or not url.hostname.endswith((".googleusercontent.com", ".google.com")):
            raise ValueError("Unexpected redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def export(file_id, destination):
    if not re.fullmatch(r"[\w-]{1,256}", file_id, re.ASCII):
        raise ValueError("Invalid file")
    email = os.environ["PILOT_GOG_ACCOUNT"]
    gog = [os.environ["PILOT_GOG_BIN"], "--no-input", "--json", "--account=" + email]

    def run(*args):
        return json.loads(subprocess.check_output([*gog, *args], timeout=25, stderr=subprocess.DEVNULL))

    params = {"fileId": file_id, "mimeType": XLSX}
    job = run("api", "call", "drive", "v3", "files.download", "--scope=" + SCOPE,
              "--allow-write", "--force", "--params=" + json.dumps(params))
    for _ in range(6):
        if job.get("done"):
            break
        time.sleep(3)
        job = run("--readonly", "api", "call", "drive", "v3", "operations.get", "--scope=" + SCOPE,
                  "--params=" + json.dumps({"name": job["name"]}))
    uri = job["response"]["downloadUri"]
    if urllib.parse.urlsplit(uri).netloc != "docs.google.com" or not uri.startswith("https://"):
        raise ValueError("Unexpected download host")
    client = json.loads(Path(os.environ["PILOT_GOOGLE_CLIENT_FILE"]).read_text())["installed"]
    # gog exports only to a file. Keep the exchange on private tmpfs and unlink before networking.
    with tempfile.TemporaryDirectory(dir="/dev/shm") as tmp:
        token = Path(tmp) / "oauth.json"
        run("auth", "tokens", "export", email, "--out=" + str(token))
        refresh = json.loads(token.read_text())["refresh_token"]
    body = urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": refresh,
                                  "client_id": client["client_id"], "client_secret": client["client_secret"]})
    opener = urllib.request.build_opener(GoogleRedirect)
    with opener.open("https://oauth2.googleapis.com/token", data=body.encode(), timeout=12) as response:
        access = json.load(response)["access_token"]
    request = urllib.request.Request(uri)
    request.add_unredirected_header("Authorization", "Bearer " + access)
    with opener.open(request, timeout=55) as response, destination.open("xb") as output:
        while chunk := response.read(256 * 1024):
            if output.tell() + len(chunk) > 192_000_000:
                raise ValueError("Oversize download")
            output.write(chunk)


if __name__ == "__main__":
    try:
        export(sys.argv[1], Path(sys.argv[2]))
    except Exception as error:
        print(type(error).__name__, getattr(error, "code", ""), file=sys.stderr)
        sys.exit(1)
