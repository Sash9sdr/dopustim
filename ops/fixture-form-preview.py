"""Isolated preview on localhost. No contact with real identities, SMTP, checkout or the Internet."""
import json
import os
from pathlib import Path
import runpy
import socket
import sys
import time
from unittest.mock import patch

root = Path(sys.argv[1]).resolve()
assert root.name.startswith("forms-test-") and not (root / "form-preview.sqlite3").exists()
sys.path.insert(0, "app")
address = "preview@example.test"
channel = root / "speech.sock"


def offline(event, args):
    if event == "socket.connect" and args[0].family == socket.AF_UNIX and args[1] == str(channel):
        return
    if event in {"socket.connect", "socket.getaddrinfo"}:
        (root / "outbound-attempt").touch()
        raise AssertionError("Unexpected network request")


sys.addaudithook(offline)
config = dict(NEWSPAPER_SMTP_HOST="localhost.invalid", NEWSPAPER_SMTP_FROM="no-reply@example.test",
              NEWSPAPER_ADMIN_EMAIL=address, DOPUSTIM_PUBLIC_REGISTRATION="0", DOPUSTIM_PAYMENT_MODE="off",
              DOPUSTIM_FORMS_PREVIEW="1", DOPUSTIM_PREVIEW_EMAILS=address, DOPUSTIM_DICTATION_SOCKET=str(channel))
os.environ.update(config)
app = runpy.run_path("app/start-site.py")


class Loopback(app["SiteServer"]):
    def send_mail(self, message):
        raise AssertionError("No email may leave this fixture")

    def send_login(self, email, code, link):
        assert email == address
        (root / "demo-mail" / "test.json").write_text(json.dumps({
            "email": email, "code": code, "sent": time.time(), "link": link,
        }))


with patch.dict(os.environ, config, clear=True):
    preview = app["PRIVATE_PREVIEW_ORIGIN"]
    for origin, bad in [(app["PUBLIC_STOREFRONT_ORIGIN"], {}),
                        (preview, {"DOPUSTIM_PREVIEW_EMAILS": ""}),
                        (preview, {"DOPUSTIM_PREVIEW_EMAILS": address + ",other@example.test"}),
                        (preview, {"DOPUSTIM_CLIENT_ACCESS": "0"})]:
        with patch.dict(os.environ, bad), Loopback(0, root, origin, False) as closed:
            assert not closed.form_preview and not closed.private_access(address)
            assert not closed.dictation_available and not closed.intake_enabled
    (root / "demo-mail").mkdir()
    with Loopback(0, root, preview, False) as site:
        assert site.form_preview and site.private_access(address)
        assert not site.private_access("other@example.test") and not site.admin_keys
        assert not site.intake_enabled and not site.public_registration and not site.checkout_open
        assert not site.creative_preview and site.polza is None and site.videos.provider is None
        assert site.database.name == "form-preview.sqlite3"
        site.host_header = "127.0.0.1:" + str(site.server_port)
        site.origin = "http://" + site.host_header
        site.secure = False
        print(site.origin, flush=True)
        site.serve_forever()
