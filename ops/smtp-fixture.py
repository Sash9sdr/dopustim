"""Run an isolated storefront and a loopback TLS SMTP capture for the browser test."""

import json
import os
from pathlib import Path
import runpy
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
        recipient = None
        for line in self.rfile:
            command = line.decode("ascii", errors="replace").strip()
            if command.upper().startswith(("EHLO ", "HELO ")):
                self.reply("250 local SMTP capture")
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


def serve(data):
    cert, key = data / "smtp-cert.pem", data / "smtp-key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-keyout", key, "-out", cert, "-subj", "/CN=Dopustim local SMTP test",
                    "-addext", "subjectAltName=IP:127.0.0.1"],
                   check=True, capture_output=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    with Capture(data, tls) as receiver:
        thread = Thread(target=receiver.serve_forever, daemon=True)
        thread.start()
        try:
            os.environ.update(SSL_CERT_FILE=str(cert), NEWSPAPER_SMTP_HOST="127.0.0.1",
                              NEWSPAPER_SMTP_PORT=str(receiver.server_address[1]), NEWSPAPER_SMTP_MODE="ssl",
                              NEWSPAPER_SMTP_FROM="orders@example.test", NEWSPAPER_SMTP_USER="",
                              NEWSPAPER_CLAMD_SOCKET="", NEWSPAPER_ADMIN_EMAIL="owner@example.test",
                              POLZA_API_KEY="", DOPUSTIM_CREATIVE_PREVIEW="0", DOPUSTIM_PREVIEW_EMAILS="")
            sys.path.insert(0, str(ROOT / "app"))
            app = runpy.run_path(str(ROOT / "app" / "start-site.py"))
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
    serve(Path(sys.argv[1]))
