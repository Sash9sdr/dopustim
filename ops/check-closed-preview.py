"""Regression: real-mode archive access, disabled intake and no external checkout calls."""
from contextlib import closing
from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
from queue import Queue
from runpy import run_path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import time
from urllib.request import HTTPCookieProcessor, build_opener
from uuid import uuid4
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
app = run_path(str(ROOT / "app" / "start-site.py"))
api = run_path(str(ROOT / "ops" / "check-release.py"))["api"]


def check():
    os.environ.update(NEWSPAPER_SMTP_HOST="localhost.invalid", NEWSPAPER_SMTP_FROM="no-reply@example.test",
                      NEWSPAPER_ADMIN_EMAIL="admin@example.test", POLZA_API_KEY="fixture-value-not-a-key",
                      DOPUSTIM_INTAKE_READY="1", DOPUSTIM_AI_ROUTE_READY="1")
    letters = Queue()

    class IsolatedSite(app["SiteServer"]):
        def send_login(self, address, code, link):
            letters.put((address, code))

        def send_mail(self, message):
            raise AssertionError("This test never sends mail")

    with TemporaryDirectory(prefix="closed-preview-") as data:
        with IsolatedSite(0, Path(data), "http://127.0.0.1", False) as server:
            server.host_header = "127.0.0.1:" + str(server.server_port)
            server.origin = origin = "http://" + server.host_header
            assert not server.synthetic_checkout and server.polza is None and server.videos.provider is None
            # A local edition requires neither a Polza key nor an outbound request.
            sample = dict(name="Иван", occasion="Праздник", traits="Мастер на все руки",
                          memory="Собрали вместе велосипед.", wish="Удачи!", sender="Аня")
            for edition in ("christmas", "soviet-new-year", "hogwarts"):
                local = server.prepare_edition({"edition": edition, "answers": sample})
                assert local["local"] and not local["demo"] and local["answers"] == sample
                assert local["horoscope"]["entries"]
            client = build_opener(HTTPCookieProcessor(CookieJar()))
            visitor = build_opener()
            known, unknown = "reader@example.test", "nobody@example.test"
            now = int(time())
            paper, book = str(uuid4()), str(uuid4())
            with closing(server.connect()) as db, db:
                db.execute("INSERT INTO customers VALUES (?,?)", (known, now))
                db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)", (known, paper, "Тест", "christmas", now, "{}"))
                db.execute("INSERT INTO book_briefs VALUES (?,?,?,?,?)", (known, book, "Тест", now, "{}"))
                # An earlier version could have created an unused challenge for a stranger.
                previous = "A" * 22
                db.execute("INSERT INTO challenges (id,email,code,link,expires) VALUES (?,?,?,?,?)",
                           (previous, unknown, server.proof(previous, "00000001"), "", now + 600))
            runner = Thread(target=server.serve_forever)
            runner.start()
            try:
                def check_closed(user):
                    for endpoint in ("orders", "book-briefs", "voice/transcribe", "photo-generations/" + uuid4().hex,
                                     "text-edit"):
                        assert api(user, origin, "/api/" + endpoint, {}, 403) ["error"] in ("intake_closed","view_access_required")

                check_closed(visitor)
                raw = api(visitor, origin, "/api/login/request", {"email": unknown})
                assert set(raw) == {"challenge"} and app["KEY"].fullmatch(raw["challenge"])
                assert api(visitor, origin, "/api/login/verify", {
                    "challenge": previous, "code": "00000001"}, 400) == {"error": "proof"}
                with closing(server.connect()) as db:
                    assert db.execute("SELECT COUNT(*) FROM challenges WHERE id!=?", (previous,)).fetchone()[0] == 0
                    assert db.execute("SELECT COUNT(*) FROM customers WHERE email=?", (unknown,)).fetchone()[0] == 0
                    assert db.execute("SELECT COUNT(*) FROM sends WHERE email=?", (unknown,)).fetchone()[0] == 0
                ticket = api(client, origin, "/api/login/request", {"email": known})
                assert ticket.keys() == raw.keys()
                address, code = letters.get(timeout=3)
                assert address == known and letters.empty()
                assert api(client, origin, "/api/login/verify", {**ticket, "code": code}) == {"email": known}
                check_closed(client)
                for path, key in [("orders", paper), ("book-briefs", book)]:
                    item = "/api/" + path + "/" + key
                    assert api(client, origin, item)["id"] == key
                    assert api(visitor, origin, item, status=401) == {"error": "login"}
                with closing(server.connect()) as db:
                    for table, count in (("orders", 1), ("book_briefs", 1), ("book_sources", 0), ("video_jobs", 0)):
                        assert db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0] == count
            finally:
                server.shutdown()
                runner.join()
        with app["SiteServer"](0, Path(data), "http://127.0.0.1", True) as demo:
            assert demo.synthetic_checkout and demo.polza is None and demo.videos.provider is None
            assert demo.database.name == "demo.sqlite3"
    with TemporaryDirectory(prefix="creative-preview-") as data, patch.dict(os.environ, DOPUSTIM_CREATIVE_PREVIEW="1"):
        # A stale preview config must not reactivate media, transcription or forecasts.
        for host in ("PUBLIC_STOREFRONT_ORIGIN","PRIVATE_PREVIEW_ORIGIN"):
            with patch.dict(os.environ, DOPUSTIM_PREVIEW_EMAILS=unknown, DOPUSTIM_HOROSCOPE_POLZA="1"), IsolatedSite(
                    0, Path(data), app[host], False) as server:
                assert not server.creative_preview and not server.intake_enabled
                assert server.polza is None and server.videos.provider is None
                server.host_header = "127.0.0.1:" + str(server.server_port)
                server.origin = origin = "http://" + server.host_header
                server.secure = False
                runner = Thread(target=server.serve_forever)
                runner.start()
                try:
                    client = build_opener(HTTPCookieProcessor(CookieJar()))
                    state = api(client, origin, "/api/session")
                    assert not state.get("creativePreview")
                    for path in ("/privacy", "/consent", "/newspaper", "/book"):
                        with client.open(origin + path, timeout=5) as response:
                            assert "Polza.ai" not in response.read().decode(), path
                            assert "microphone=()" in response.headers["Permissions-Policy"]
                    for endpoint in ("orders", "book-briefs", "text-edit", "voice/transcribe","photo-generations/dummy"):
                        assert api(client, origin, "/api/" + endpoint, {}, 403) ["error"] in ("intake_closed","view_access_required")
                finally:
                    server.shutdown()
                    runner.join()
    print("Closed preview: archive preserved, intake rejected, old signup denied, real AI disabled")


if __name__ == "__main__":
    check()
