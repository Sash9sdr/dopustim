"""Non-demo storefront regression. Only a temporary DB and a loopback SMTP/TLS capture."""
from base64 import b64encode
from contextlib import closing, contextmanager
from email import policy
from email.parser import BytesParser
from http.client import HTTPConnection
from http.cookies import SimpleCookie
import csv
from datetime import datetime
from zoneinfo import ZoneInfo
import json
import os
from pathlib import Path
import re
from runpy import run_path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
app = run_path(str(ROOT / "app" / "start-site.py"))
fixture = run_path(str(ROOT / "ops" / "check-release.py"))
Capture = run_path(str(ROOT / "ops" / "smtp-fixture.py"))["Capture"]
PUBLIC = app["PUBLIC_STOREFRONT_ORIGIN"]
PRIVATE = app["PRIVATE_PREVIEW_ORIGIN"]
OWNER, READER, OTHER = "owner@example.test", "reader@example.test", "paper@example.test"
STAGE = {"DOPUSTIM_CLIENT_ACCESS": "1", "DOPUSTIM_CLIENT_EMAILS": f" {READER.upper()}, {OWNER}"}
CLOSED = {"email": None, "demo": False}


@contextmanager
def serve(server):
    with server:
        runner = Thread(target=server.serve_forever, kwargs={"poll_interval": .025})
        runner.start()
        try:
            yield server
        finally:
            server.shutdown()
            runner.join()


@contextmanager
def storefront(data, origin, settings):
    with patch.dict(os.environ, settings), serve(app["SiteServer"](0, data, origin, False)) as site:
        assert not site.synthetic_checkout and not site.creative_preview
        assert site.polza is None and site.videos.provider is None
        yield site


class Browser:
    """Loopback reverse-proxy client: production Host/Origin, no public network."""
    def __init__(self, site):
        self.site = site
        self.cookie = ""
        self.headers = {}

    def api(self, path, body=None, status=200):
        headers = {"Host": self.site.host_header, "Cookie": self.cookie}
        if self.site.storefront_access:
            ticket = self.site.storefront_access.ticket(self.site, int(time.time()) + 60)
            headers["Cookie"] = f'{app["ACCESS_COOKIE"]}={ticket}; {self.cookie}'
        if body is not None:
            headers.update({"Origin": self.site.origin, "Content-Type": "application/json"})
        headers.update(self.headers)
        with closing(HTTPConnection("127.0.0.1", self.site.server_port, timeout=5)) as http:
            http.request("GET" if body is None else "POST", path,
                         None if body is None else json.dumps(body).encode(), headers)
            with http.getresponse() as response:
                assert response.status == status, (path, response.status, status)
                assert response.getheader("Cache-Control") == "no-store"
                cookie = response.getheader("Set-Cookie")
                if cookie:
                    entry = SimpleCookie(cookie)["newspaper_session"]
                    assert entry["httponly"] and entry["secure"] and entry["samesite"] == "Lax"
                    self.cookie = f"newspaper_session={entry.value}"
                return json.load(response)


def mailbox(smtp):
    return set(smtp.inbox.glob("*.eml"))


def next_mail(smtp, before, recipient):
    deadline = time.monotonic() + 4
    while not (new := mailbox(smtp) - before) and time.monotonic() < deadline:
        time.sleep(.02)
    assert len(new) == 1, "Expected exactly one message"
    letter = BytesParser(policy=policy.default).parsebytes(new.pop().read_bytes())
    assert str(letter["To"]) == recipient and not letter["Cc"] and not letter["Bcc"]
    assert letter["Date"] and letter["Message-ID"] and not list(letter.iter_attachments())
    return letter


def login(client, smtp, address, *, by_link=False, new=True, product=None, wait=0):
    before = mailbox(smtp)
    message = {"email": address, "returnTo": "account"}
    if product:
        message["requestProduct"] = product
    ticket = client.api("/api/login/request", message)
    assert ticket.pop("signupWait",0) == wait and set(ticket) == {"challenge"}
    mail = next_mail(smtp, before, address)
    body = mail.get_content()
    code = re.search(r"Код для входа: ([0-9]{8})", body)[1]
    return_path = "/account"  # Stale requestProduct hints must not restart an application.
    url = f"{client.site.origin}{return_path}#/login/{ticket['challenge']}/"
    link = re.search(re.escape(url) + r"([a-zA-Z0-9_-]{43})", body)[1]
    with closing(client.site.connect()) as db:
        assert bool(db.execute("SELECT 1 FROM customers WHERE email=?", (address,)).fetchone()) != new
    proof = {"link": link} if by_link else {"code": code}
    identity = {"email": address}
    if address == OWNER and client.site.admin_keys:
        identity["adminEntry"] = "/account/workspace"
    assert client.api("/api/login/verify", {**ticket, **proof}) == identity
    for stale in ({"code": code}, {"link": link}):
        assert client.api("/api/login/verify", {**ticket, **stale}, 400) == {"error": "proof"}
    assert client.api("/api/session")["email"] == address


def blocked(client, address, wait=0):
    ticket = client.api("/api/login/request", {"email": address})
    assert ticket.pop("signupWait",0) == wait and set(ticket) == {"challenge"} and app["KEY"].fullmatch(ticket["challenge"])
    with closing(client.site.connect()) as db:
        assert not db.execute("SELECT 1 FROM challenges WHERE id=?", (ticket["challenge"],)).fetchone()
        assert not db.execute("SELECT 1 FROM sends WHERE email=?", (address,)).fetchone()


def closed(client):
    for endpoint in ("orders", "book-briefs", "text-edit", "voice/transcribe", "photo-generations/" + uuid4().hex):
        assert client.api("/api/" + endpoint, {}, 403) == {"error": "intake_closed"}


def legal(client, intake):
    state = client.api("/api/legal")
    assert state["intake"] is intake and not state["accepted"] and not state["receipt"]
    terms = {"action": "terms", "version": state["terms"], "scope": state["scope"]}
    assert client.api("/api/legal", terms)["accepted"]
    consent = {"action": "allow", "version": state["drafts"], "scope": state["scope"]}
    materials = {"action": "materials", "version": state["materials"], "scope": state["scope"],
                 "terms": state["terms"], "acceptTerms": True, "confirmRights": True}
    if intake:
        assert client.api("/api/legal", materials)["confirmed"]
        assert client.api("/api/legal", consent)["receipt"]
        assert not client.api("/api/legal", {**consent, "action": "withdraw"})["receipt"]
    else:
        assert client.api("/api/legal", materials, 403) == {"error": "intake_closed"}
        assert client.api("/api/legal", consent, 403) == {"error": "intake_closed"}


def check_public(data, smtp):
    # No preview, provider key, private allowlist or legacy flag can do a public launch.
    with storefront(data, PUBLIC, STAGE) as site:
        assert site.database.name == "site.sqlite3"
        user = Browser(site)
        assert user.api("/api/session") == CLOSED
        blocked(user, READER)
        closed(user)
        assert not mailbox(smtp)
    with storefront(data, PUBLIC, {"DOPUSTIM_PUBLIC_REQUESTS": "0"}) as site:
        user = Browser(site)
        assert user.api("/api/session") == {**CLOSED, "registration": True}
        login(user, smtp, OTHER, by_link=True)
        legal(user, False)
        closed(user)
    with storefront(data, PUBLIC, {"DOPUSTIM_PUBLIC_REQUESTS": "0", "DOPUSTIM_PUBLIC_REGISTRATION": "0"}) as site:
        user = Browser(site)
        assert user.api("/api/session") == CLOSED
        # The existing customer keeps access when registration closes again.
        with closing(site.connect()) as db, db:
            db.execute("DELETE FROM sends")
        login(user, smtp, OTHER, new=False)
        closed(user)
        assert user.api("/api/orders") == {"orders": []}


def admin_fixture(site):
    # Test the request data path behind its real admin session gate. WebAuthn
    # registration and authentication themselves are covered by the browser suite.
    token = "A" * 43
    with closing(site.connect()) as db, db:
        db.execute("INSERT INTO admin_sessions VALUES (?,?,?)",
                   (app["digest"](token), OWNER, int(time.time()) + 600))
    admin = Browser(site)
    admin.cookie = f"__Host-dopustim_admin={token}"
    return admin


def check_public_requests(data, smtp):
    requests, admin_path = "/api/requests", "/api/admin/requests"
    empty = {"requests": []}
    newspaper = {"product": "newspaper"}
    book = {"product": "book"}
    now = int(time.time())
    with storefront(data, PUBLIC, {}) as site:
        visitor = Browser(site)
        assert visitor.api("/api/session") == {**CLOSED, "registration": True}
        assert visitor.api(requests, status=401) == {"error": "login"}
        assert visitor.api(requests, newspaper, 401) == {"error": "login"}
        assert visitor.api(admin_path, {"page": 0}, 404) == {"error": "missing"}
        with closing(site.connect()) as db, db:
            db.execute("DELETE FROM sends")
            db.execute("DELETE FROM public_signup_sends")
            client = site.proof("public-signup-ip", "127.0.0.1")
            db.executemany("INSERT INTO public_signup_sends VALUES (?,?)",
                           [(client, now)] * (app["SIGNUP_PER_IP"] - 1))
        first = Browser(site)
        login(first, smtp, READER, by_link=True, product="book")
        # A burst of public signup mail does not consume access to current accounts.
        blocked(visitor, "new-reader@example.test", wait=1)
        visitor.headers = {"X-Real-IP": "192.0.2.3"}
        with closing(site.connect()) as db, db:
            db.executemany("INSERT INTO public_signup_sends VALUES (?,?)",
                           [("fixture-quota", now)] * app["SIGNUP_TOTAL"])
        blocked(visitor, "another-reader@example.test", wait=1)
        visitor.headers = {}
        login(visitor, smtp, OTHER, new=False, wait=1)
        before = mailbox(smtp)
        assert first.api(requests) == empty  # Following the link has no side effects.
        assert first.api(requests, newspaper, 403) == {"error": "requests_closed"}
        legal(first, False)
        for invalid in ({}, {"product": "pdf"}, {"product": ["book"]}, {**book, "recipient": OTHER},
                        {**book, "notes": "private text"}, {**book, "email": OTHER}):
            assert first.api(requests + "/cancel", invalid, 400) == {"error": "request_product"}
        first.headers = {"Origin": "https://other.example.test"}
        assert first.api(requests, newspaper, 403) == {"error": "origin"}
        first.headers = {}
        for product in (newspaper, book):
            assert first.api(requests, product, 403) == {"error": "requests_closed"}
        assert first.api(requests) == empty
        # Simulate the records that predate the change to a read-only showcase.
        with closing(site.connect()) as db, db:
            db.executemany("INSERT INTO product_requests VALUES (?,?,?)",
                           [(READER, product, now) for product in ("newspaper", "book")])
        saved = {"requests": [{**newspaper, "created": now}]}
        assert len(first.api(requests)["requests"]) == 2
        assert visitor.api(requests) == empty  # Cannot read or cancel someone else's request.
        assert visitor.api(requests + "/cancel", newspaper) == empty
        assert first.api(admin_path, {"page": 0}, 404) == {"error": "missing"}
        admin = admin_fixture(site)
        listing = admin.api(admin_path, {"page": 0})
        assert listing["page"] == 0 and not listing["hasMore"] and len(listing["requests"]) == 2
        for row in listing["requests"]:
            assert set(row) == {"email", "product", "created"} and row["email"] == READER
        assert admin.api(admin_path, {"page": True}, 400) == {"error": "admin_query"}
        cutoff = now - app["REQUEST_LIFETIME"]
        with closing(site.connect()) as db, db:
            db.execute("UPDATE product_requests SET created=? WHERE product='book'", (cutoff,))
            clients = [f"paging-{i}@example.test" for i in range(app["ADMIN_PAGE_SIZE"])]
            db.executemany("INSERT INTO customers VALUES (?,?)", [(email, now) for email in clients])
            db.executemany("INSERT INTO product_requests VALUES (?,'book',?)", [(email, now) for email in clients])
        assert first.api(requests) == saved
        page1, page2 = (admin.api(admin_path, {"page": n}) for n in range(2))
        assert page1["hasMore"] and len(page1["requests"]) == app["ADMIN_PAGE_SIZE"]
        assert not page2["hasMore"] and len(page2["requests"]) == 1 and page2["page"] == 1
        assert not set(row["email"] for row in page1["requests"]) & set(row["email"] for row in page2["requests"])
        # Periodic cleanup removes expired rows even without another customer request.
        with closing(site.connect()) as db, db:
            rate_cutoff = now - app["LOGIN_RATE_WINDOW"]
            assert not db.execute("SELECT 1 FROM sends WHERE ip IN ('127.0.0.1','192.0.2.3')").fetchone()
            db.execute("INSERT INTO sessions VALUES ('expired-session',?,?)", (READER, now))
            db.execute("INSERT INTO request_removals(subject,removed,reason) VALUES ('old',?,'expired')",
                       (now - 4 * 366 * 86400,))
            db.execute("INSERT INTO sends VALUES ('old-attempt','192.0.2.1',?)", (rate_cutoff,))
            db.execute("INSERT INTO public_signup_sends VALUES ('old-signup',?)", (rate_cutoff,))
            db.execute("INSERT INTO challenges(id,email,code,link,expires) VALUES (?,?,?,?,?)",
                       ("expired", READER, "unused", "unused", now))
        site.cleanup_at = 0
        deadline = time.monotonic() + 2
        with closing(site.connect()) as db:
            while db.execute("SELECT 1 FROM product_requests WHERE created<=?", (cutoff,)).fetchone():
                assert time.monotonic() < deadline
                time.sleep(.025)
            # Maintenance commits all scheduled expiry together; the active
            # rate constraints and verified customer remain in place.
            assert db.execute("SELECT COUNT(*) FROM sends WHERE sent<=?", (rate_cutoff,)).fetchone()[0] == 0
            assert db.execute("SELECT COUNT(*) FROM public_signup_sends WHERE sent<=?", (rate_cutoff,)).fetchone()[0] == 0
            assert not db.execute("SELECT 1 FROM challenges WHERE id='expired'").fetchone()
            assert not db.execute("SELECT 1 FROM sessions WHERE token='expired-session'").fetchone()
            evidence = site.proof("request-removal", READER)
            assert [tuple(row) for row in db.execute("SELECT subject,reason FROM request_removals")] == [
                (evidence, "expired")]
            assert db.execute("SELECT COUNT(*) FROM public_signup_sends").fetchone()[0] >= app["SIGNUP_TOTAL"]
        with closing(site.connect()) as db, db:
            db.execute("INSERT INTO product_requests VALUES (?,'book',?)", (READER, now))
        assert first.api(requests, book, 403) == {"error": "requests_closed"}
        assert first.api(requests + "/cancel", book) == saved
        assert first.api(requests + "/cancel", book) == saved
        with closing(site.connect()) as db:
            assert [tuple(row) for row in db.execute("SELECT subject,reason FROM request_removals ORDER BY id")] == [
                (evidence, "expired"), (evidence, "cancelled")]
        export = run_path(str(ROOT / "ops" / "export-request-removals.py"))["export"]
        output = data / "removed.csv"
        day = datetime.fromtimestamp(now, ZoneInfo("Asia/Yekaterinburg")).date()
        assert export(site.database, day, output) == 2
        assert output.stat().st_mode & 0o077 == 0
        with output.open(encoding="utf-8-sig") as stream:
            rows = list(csv.reader(stream, delimiter=";"))
        assert [row[1] for row in rows[1:]] == [evidence, evidence]
        assert READER not in output.read_text(encoding="utf-8")
        try:
            export(site.database, day, output)
        except FileExistsError:
            pass
        else:
            raise AssertionError("Overwrote previous evidence")
        closed(first)
        assert first.api("/api/payment", {}, 404) == {"error": "missing"}
        assert mailbox(smtp) == before
        cookie = first.cookie
    # Legacy deployment settings cannot reopen requests.
    with storefront(data, PUBLIC, {"DOPUSTIM_PUBLIC_REQUESTS": "1"}) as site:
        paused = Browser(site)
        paused.cookie = cookie
        assert paused.api("/api/session") == {"email": READER, "demo": False, "registration": True}
        assert paused.api(requests) == saved
        assert paused.api(requests, book, 403) == {"error": "requests_closed"}
        assert paused.api(requests + "/cancel", newspaper) == empty
        assert mailbox(smtp) == before


def check_stage(data, smtp):
    initial = mailbox(smtp)
    for settings in ({"DOPUSTIM_CLIENT_ACCESS": "1"}, {"DOPUSTIM_CLIENT_EMAILS": READER},
                     {**STAGE, "DOPUSTIM_CLIENT_ACCESS": "0"}, {**STAGE, "DOPUSTIM_CLIENT_EMAILS": READER + ",*"},
                     {**STAGE, "DOPUSTIM_CLIENT_EMAILS": READER + ",x@-invalid.example"}):
        with storefront(data, PRIVATE, settings) as site:
            assert site.database.name == "client.sqlite3" and not site.intake_enabled
            assert Browser(site).api("/api/session") == CLOSED
    with storefront(data, PRIVATE, STAGE) as site:
        assert site.database.name == "client.sqlite3" and site.intake_enabled
        user = Browser(site)
        assert user.api("/api/session") == {**CLOSED, "registration": True, "intake": True}
        assert user.api("/api/requests", status=404) == {"error": "missing"}
        assert user.api("/demo-mail", status=404) == {"error": "missing"}
        blocked(user, OTHER)  # Was verified on the public server.
        assert not (data / "demo-mail").exists() and mailbox(smtp) == initial
        login(user, smtp, READER)
        assert user.api("/api/orders", {}, 403) == {"error": "terms_required"}
        legal(user, True)
        assert user.api("/api/voice/transcribe", {}, 503) == {"error": "voice_offline"}
        assert user.api("/api/photo-generations/" + uuid4().hex, {}, 503) == {"error": "generation_offline"}
        assert user.api("/api/payment", {}, 404) == {"error": "missing"}
        answers = dict(name="Иван", occasion="Праздник", traits="Мастер на все руки",
                       memory="Собрали вместе велосипед.", wish="Удачи!", sender="Аня")
        result = user.api("/api/text-edit", {"edition": "christmas", "answers": answers})
        assert result["local"] and not result["demo"] and result["answers"] == answers
        before = mailbox(smtp)
        pdf = b64encode(fixture["fixture_pdf"]()).decode()
        order = {"id": str(uuid4()), "owner": READER, "title": "Выпуск", "theme": "christmas", "pdf": pdf,
                 "pages": [{"jpeg": b64encode(fixture["BOOK_JPEG"]).decode(), "alt": "Герой", "text": "Иван"}]}
        assert user.api("/api/orders", {**order, "recipient": OTHER}, 400) == {"error": "order"}
        for _ in range(2):
            assert user.api("/api/orders", order) == {"id": order["id"]}
        assert user.api("/api/orders/" + order["id"])["pdf"] == pdf
        mail = next_mail(smtp, before, READER)
        for mime in ("plain", "html"):
            content = mail.get_body(preferencelist=(mime,)).get_content()
            assert PRIVATE + "/newspaper?order=" + order["id"] in content and "Иван" not in content
        before = mailbox(smtp)
        book = {"id": str(uuid4()), "owner": READER,
                "answers": {"volume": "chamber-of-secrets", "recipient": "gift", "hero": "Иван", "role": "teacher",
                            "appearance": "Тёмные волосы и очки", "age": "38",
                            "country": "Россия", "city": "Пермь", "character": "Любит карты", "hobbies": "Читает",
                            "strength": "Внимательность", "weakness": "Спешка", "house": "Когтевран",
                            "motherSkip": "yes", "fatherSkip": "yes", "sisterSkip": "yes", "brotherSkip": "yes"}}
        assert user.api("/api/book-briefs", book)["id"] == book["id"]
        assert user.api("/api/book-briefs/" + book["id"])["status"] == "new"
        assert mailbox(smtp) == before  # Only an administrator may issue the finished book.
        assert user.api("/api/admin/book/send", {}, 404) == {"error": "missing"}
        cookie = user.cookie
    with storefront(data, PRIVATE, {**STAGE, "DOPUSTIM_CLIENT_EMAILS": OWNER}) as site:
        revoked = Browser(site)
        revoked.cookie = cookie
        assert revoked.api("/api/session")["email"] is None
        assert revoked.api("/api/orders", status=401) == {"error": "login"}
        try:
            site.send_ready("book", READER, book["id"])
        except OSError:
            pass
        else:
            raise AssertionError("Mail was sent after removal from private list")
    assert len(mailbox(smtp) - initial) == 2


def check_capacity(data, smtp):
    with storefront(data, PUBLIC, {}) as site:
        user = Browser(site)
        now = int(time.time())
        with closing(site.connect()) as db, db:
            db.execute("INSERT INTO customers VALUES(?,?)",(OTHER, now))
            db.executemany("INSERT INTO public_signup_sends VALUES (?,?)",
                           [("other-network",now)]*(app["SIGNUP_TOTAL"]-1))
        login(user,smtp,READER)
        before = mailbox(smtp)
        blocked(user,"next@example.test",wait=1)
        login(Browser(site),smtp,OTHER,new=False,wait=1)
        assert len(mailbox(smtp)-before)==1
        with closing(site.connect()) as db, db:
            db.execute("DELETE FROM public_signup_sends")
            db.executemany("INSERT INTO mail_budget VALUES (?, 'signup')",[(now,)]*(app["SIGNUP_DAY"]-1))
        blocked(user,"daily@example.test",wait=24)
        with closing(site.connect()) as db, db:
            db.executemany("INSERT INTO mail_budget VALUES (?, 'login')",
                           [(now,)]*(app["LOGIN_DAY"]-app["SIGNUP_DAY"]-1))
        assert user.api("/api/login/request",{"email":OWNER},429)=={"error":"mail_capacity"}
        site.send_ready("newspaper",READER,str(uuid4()))  # Orders have a separate reserve.
        with closing(site.connect()) as db, db:
            db.executemany("INSERT INTO mail_budget VALUES (?, 'order')",
                           [(now,)]*(app["MAIL_DAY"]-app["LOGIN_DAY"]-1))
        try:
            site.send_ready("newspaper",READER,str(uuid4()))
        except OSError:
            pass
        else:
            raise AssertionError("Daily budget exceeded")
        with closing(site.connect()) as db, db:
            db.execute("UPDATE mail_budget SET reserved=reserved-86401")
        login(Browser(site),smtp,OWNER)
    print("SMTP capacity, protected access, reserved notifications and rollover OK")


def check():
    with TemporaryDirectory(prefix="dopustim-client-") as directory:
        data = Path(directory)
        cert, key = data / "cert.pem", data / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-keyout", key, "-out", cert, "-subj", "/CN=Local",
                        "-addext", "subjectAltName=IP:127.0.0.1"], check=True, capture_output=True)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        with serve(Capture(data, tls)) as smtp, patch.dict(os.environ, {
            "SSL_CERT_FILE": str(cert), "NEWSPAPER_SMTP_HOST": "127.0.0.1",
            "NEWSPAPER_SMTP_PORT": str(smtp.server_address[1]), "NEWSPAPER_SMTP_MODE": "ssl",
            "NEWSPAPER_SMTP_FROM": "orders@example.test", "NEWSPAPER_ADMIN_EMAIL": OWNER,
            "DOPUSTIM_CREATIVE_PREVIEW": "1", "DOPUSTIM_PREVIEW_EMAILS": OTHER,
            "POLZA_API_KEY": "fixture-not-a-key", "DOPUSTIM_INTAKE_READY": "1",
        }, clear=True), patch.dict(app["SiteServer"].__init__.__globals__, Polza=None):
            check_public(data, smtp)
            check_public_requests(data, smtp)
            check_stage(data, smtp)
            with TemporaryDirectory() as isolated:
                check_capacity(Path(isolated), smtp)
    print("Non-demo TLS email: bounded signup, new requests blocked, old requests cancellable, separate private fulfilment OK")


if __name__ == "__main__":
    check()
