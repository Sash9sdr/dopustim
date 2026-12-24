"""Run an isolated storefront and a loopback TLS SMTP capture for the browser test."""

import base64
import json
import os
from pathlib import Path
import runpy
import secrets
import socketserver
import ssl
import subprocess
import sys
from threading import Thread
from uuid import uuid4


RECIPIENTS = {"paper@example.test", "reader@example.test", "owner@example.test"}
ROOT = Path(__file__).resolve().parents[1]


class IncomingMail(socketserver.StreamRequestHandler):
    def reply(self, text):
        self.wfile.write(text.encode("ascii") + b"\r\n")

    def handle(self):
        self.reply("220 local SMTP capture")
        proof = getattr(self.server, "expected_auth", None)
        signed_in = proof is None
        recipient = None
        for line in self.rfile:
            command = line.decode("ascii", errors="replace").strip()
            if command.upper().startswith(("EHLO ", "HELO ")):
                if proof:
                    self.reply("250-local SMTP capture")
                    self.reply("250 AUTH PLAIN")
                else:
                    self.reply("250 local SMTP capture")
            elif proof and command.startswith("AUTH PLAIN "):
                signed_in = secrets.compare_digest(command[11:], proof)
                self.reply("235 authenticated" if signed_in else "535 authentication failed")
            elif not signed_in and command.upper() != "QUIT":
                self.reply("530 authentication required")
            elif command.upper().startswith("MAIL FROM:"):
                recipient = None
                self.reply("250 sender accepted")
            elif command.upper().startswith("RCPT TO:"):
                candidate = command.split("<", 1)[-1].split(">", 1)[0].lower()
                if candidate not in RECIPIENTS:
                    self.reply("550 only local test recipients")
                    continue
                recipient = candidate
                self.reply("250 recipient accepted")
            elif command.upper() == "DATA" and recipient:
                self.reply("354 end with a dot")
                content = bytearray()
                for part in self.rfile:
                    if part == b".\r\n":
                        target = self.server.inbox / f"{recipient}-{uuid4().hex}.eml"
                        partial = target.with_suffix(".tmp")
                        partial.write_bytes(content)
                        partial.replace(target)
                        self.reply("250 message saved")
                        break
                    content.extend(part[1:] if part.startswith(b"..") else part)
                recipient = None
            elif command.upper() == "QUIT":
                self.reply("221 closing")
                return
            else:
                self.reply("502 unsupported command")


class Capture(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, data, tls):
        self.inbox = data / "smtp"
        self.inbox.mkdir()
        self.tls = tls
        super().__init__(("127.0.0.1", 0), IncomingMail)

    def get_request(self):
        raw, address = super().get_request()
        try:
            raw.settimeout(15)
            return self.tls.wrap_socket(raw, server_side=True), address
        except OSError:
            raw.close()
            raise


def serve(data, mode=""):
    client = mode == "--client"
    registration = mode == "--registration"
    applications = mode in ("--applications", "--locked")
    cert, key = data / "smtp-cert.pem", data / "smtp-key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-keyout", key, "-out", cert, "-subj", "/CN=Dopustim local SMTP test",
                    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:dopustim-story.ru"],
                   check=True, capture_output=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    with Capture(data, tls) as receiver:
        thread = Thread(target=receiver.serve_forever, daemon=True)
        thread.start()
        try:
            for name in ("DOPUSTIM_CLIENT_ACCESS", "DOPUSTIM_CLIENT_EMAILS", "DOPUSTIM_PUBLIC_REGISTRATION",
                         "DOPUSTIM_PUBLIC_REQUESTS"):
                os.environ.pop(name, None)
            os.environ.update(SSL_CERT_FILE=str(cert), NEWSPAPER_SMTP_HOST="127.0.0.1",
                              NEWSPAPER_SMTP_PORT=str(receiver.server_address[1]), NEWSPAPER_SMTP_MODE="ssl",
                              NEWSPAPER_SMTP_FROM="orders@example.test", NEWSPAPER_SMTP_USER="",
                              NEWSPAPER_SMTP_PASSWORD="",
                              NEWSPAPER_CLAMD_SOCKET="", NEWSPAPER_ADMIN_EMAIL="owner@example.test",
                              POLZA_API_KEY="", DOPUSTIM_CREATIVE_PREVIEW="0", DOPUSTIM_PREVIEW_EMAILS="")
            sys.path.insert(0, str(ROOT / "app"))
            app = runpy.run_path(str(ROOT / "app" / "start-site.py"))
            if client or registration or applications:
                # Exercise the non-demo SiteServer, including SMTP AUTH with an ephemeral local secret.
                user, password = "orders@example.test", secrets.token_urlsafe(32)
                receiver.expected_auth = base64.b64encode(f"\0{user}\0{password}".encode()).decode()
                os.environ.update(NEWSPAPER_SMTP_USER=user, NEWSPAPER_SMTP_PASSWORD=password)
                if client:
                    os.environ.update(DOPUSTIM_CLIENT_ACCESS="1", DOPUSTIM_CLIENT_EMAILS=",".join(sorted(RECIPIENTS)))
                elif registration:
                    os.environ.update(DOPUSTIM_PUBLIC_REGISTRATION="1", DOPUSTIM_PUBLIC_REQUESTS="0")
                origin = app["PRIVATE_PREVIEW_ORIGIN" if client else "PUBLIC_STOREFRONT_ORIGIN"]
                with app["SiteServer"](0, data, origin, False) as site:
                    # The older account journeys exercise the open storefront on loopback.
                    if mode != "--locked":
                        site.storefront_access = None
                    assert not site.synthetic_checkout and site.polza is None
                    assert site.client_access == client and site.public_registration == (registration or applications)
                    assert site.intake_enabled == client
                    assert site.database.name == ("client.sqlite3" if client else "site.sqlite3")
                    # The applications suite reroutes only Chromium's DNS and keeps the canonical Host/Origin/RP.
                    if not applications:
                        site.host_header = f"localhost:{site.server_port}"
                        site.origin = f"https://{site.host_header}"
                        site.admin_keys.origin, site.admin_keys.rp_id = site.origin, "localhost"
                    site.socket = tls.wrap_socket(site.socket, server_side=True, do_handshake_on_connect=False)
                    print(json.dumps({"origin": site.origin, "port": site.server_port}), flush=True)
                    site.serve_forever()
                return
            edit_answers = app["edit_answers"]

            def local_edit(provider, body, *, reserve, demo, reserve_horoscope=None):
                return edit_answers(provider, body, reserve=reserve, demo=True)

            app["Handler"].dispatch.__globals__["edit_answers"] = local_edit
            # Test production MIME and TLS with synthetic orders and the local SMTP sink.
            class LocalSMTPFixture(app["SiteServer"]):
                synthetic_checkout = True

            with LocalSMTPFixture(0, data, "http://localhost", False) as site:
                site.host_header = f"localhost:{site.server_port}"
                site.origin = f"http://{site.host_header}"
                site.admin_keys.origin = site.origin
                print(json.dumps({"origin": site.origin}), flush=True)
                site.serve_forever()
        finally:
            receiver.shutdown()
            thread.join()


if __name__ == "__main__":
    serve(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "")
