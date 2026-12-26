"""Exercise the catalog, book page and account storage in an isolated demo."""

from contextlib import closing, contextmanager
from email import policy
from email.parser import BytesParser
from http.cookiejar import CookieJar
import base64
from hashlib import sha256
import json
import os
import re
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPCookieProcessor, Request, build_opener, urlopen
from uuid import uuid4
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
ADMIN = "owner@example.test"
ADMIN_ENTRY = "/account/workspace"
BOOK_JPEG = b"\xff\xd8\xff\xe0\x00\x02\xff\xd9"


def fixture_pdf():
    stream = b"BT /F1 14 Tf 40 790 Td (Dopustim test gift) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(pdf)
    size = len(objects) + 1
    pdf.extend(f"xref\n0 {size}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        pdf.extend(f"{offset:010d} 00000 n \n".encode())
    pdf.extend(f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(pdf)


def api(client, origin, path, body=None, status=200):
    headers = {"Content-Type": "application/json", "Origin": origin} if body is not None else {}
    request = Request(origin + path, data=None if body is None else json.dumps(body).encode(), headers=headers)
    try:
        response = client.open(request, timeout=5)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (path, status, response.status)
        return json.load(response)


def login(client, origin, data, email, return_to=None, volume=None):
    request = {"email": email}
    if return_to:
        request["returnTo"] = return_to
    if volume:
        request["volume"] = volume
    challenge = api(client, origin, "/api/login/request", request)["challenge"]
    letters = Path(data, "demo-mail").glob("*.json")
    message = next(item for letter in letters if (item := json.loads(letter.read_text(encoding="utf-8")))["email"] == email)
    return_path = {"book": "/book", "account": "/account"}.get(return_to, "/newspaper")
    if volume:
        return_path += "?volume=" + volume
    assert message["link"].startswith(origin + return_path + "#/login/")
    expected = {"email": email}
    if email == ADMIN:
        expected["adminEntry"] = ADMIN_ENTRY
    assert api(client, origin, "/api/login/verify", {"challenge": challenge, "code": message["code"]}) == expected
    state = api(client, origin, "/api/legal")
    if not state["accepted"]:
        assert state["receipt"] is None
        for endpoint in ("orders", "book-briefs", "photo-generations/" + uuid4().hex,
                         "text-edit", "voice/transcribe"):
            assert api(client, origin, "/api/" + endpoint, {}, 403) == {"error": "terms_required"}
        choice = {"action": "terms", "scope": state["scope"], "version": state["terms"]}
        assert api(client, origin, "/api/legal", {**choice, "version": "old"}, 409) == {"error": "legal_version"}
        assert api(client, origin, "/api/legal", {**choice, "scope": "wrong"}, 409) == {"error": "account_changed"}
        assert api(client, origin, "/api/legal", choice)["accepted"]
        assert api(client, origin, "/api/legal", choice)["receipt"] is None
    assert not state["confirmed"]
    for endpoint in ("orders", "book-briefs", "photo-generations/" + uuid4().hex, "text-edit", "voice/transcribe"):
        assert api(client, origin, "/api/" + endpoint, {}, 403) == {"error": "materials_required"}
    proof = {"action": "materials", "scope": state["scope"], "version": state["materials"],
             "terms": state["terms"], "acceptTerms": True, "confirmRights": True}
    for key in ("terms", "version"):
        assert api(client, origin, "/api/legal", {**proof, key: "old"}, 409) == {"error": "legal_version"}
    for key in ("acceptTerms", "confirmRights"):
        for bad in (False, 1, "true", None):
            assert api(client, origin, "/api/legal", {**proof, key: bad}, 400) == {"error": "legal_choice"}
    assert not api(client, origin, "/api/legal")["confirmed"]
    result = api(client, origin, "/api/legal", proof)
    assert result["confirmed"] and result == api(client, origin, "/api/legal", proof)


def check_legal_receipts(origin, data, customer, identifier):
    state = api(customer, origin, "/api/legal")
    assert state["accepted"] and not state["receipt"]
    for path, key in [("/terms", "terms"), ("/consent", "materials"), ("/account-consent", "drafts")]:
        with urlopen(origin + path, timeout=5) as response:
            assert sha256(response.read()).hexdigest() == state[key]
    choice = {"scope": state["scope"], "action": "allow", "version": state["drafts"]}
    assert api(customer, origin, "/api/legal", {**choice, "version": state["terms"]}, 409) == {"error": "legal_version"}
    enabled = api(customer, origin, "/api/legal", choice)
    assert enabled["receipt"] and 0 < enabled["expires"] - time.time() <= 30*24*60*60
    assert api(customer, origin, "/api/legal", choice) == enabled
    # The current version must not be a prerequisite to withdrawing an earlier grant.
    withdrawn = api(customer, origin, "/api/legal", {**choice, "action": "withdraw", "version": "old"})
    assert not withdrawn["receipt"] and withdrawn["accepted"]
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db:
        events = db.execute("SELECT action,version,receipt FROM legal_events WHERE subject=? ORDER BY id",
                            (state["scope"],)).fetchall()
        receipt = events[2][2]
        assert receipt and receipt != enabled["receipt"]
        assert events == [("terms", state["terms"], None), ("terms", state["terms"], receipt),
                          ("materials", state["materials"], receipt), ("allow", state["drafts"], enabled["receipt"]),
                          ("withdraw", state["drafts"], enabled["receipt"])]
        assert db.execute("SELECT COUNT(*) FROM legal_documents").fetchone()[0] == 3
        assert db.execute("""SELECT count(*) FROM order_declarations o JOIN legal_events e ON o.event_id=e.id
                         WHERE e.subject=o.subject AND e.action='materials' AND e.receipt=? AND o.product='book'""",
                          (receipt,)).fetchone()[0] == 2
        for version, document in db.execute("SELECT version, document FROM legal_documents"):
            assert sha256(document).hexdigest() == version
    evidence = Path(data, "proof.zip")
    command = [sys.executable, "-B", ROOT / "ops/export-order-declaration.py", Path(data, "demo.sqlite3"),
               "book", identifier, evidence]
    subprocess.run(command, check=True)
    with ZipFile(evidence) as archive:
        summary = archive.read("Подтверждения.txt").decode()
        assert identifier in summary and state["scope"] in summary and "example.test" not in summary
        for key, filename in (("terms", "terms.html.txt"), ("materials", "consent.html.txt")):
            assert sha256(archive.read(filename)).hexdigest() == state[key]
    assert not evidence.stat().st_mode & 0o077
    assert subprocess.run(command, stderr=subprocess.DEVNULL).returncode != 0
    evidence.unlink()
    command[-2] = str(uuid4())
    assert subprocess.run(command, stderr=subprocess.DEVNULL).returncode != 0 and not evidence.exists()


def check_ai_access(origin, customer):
    guest = build_opener()
    batch = "/api/photo-generations/" + uuid4().hex
    for path in ("/api/text-edit", "/api/voice/transcribe", batch):
        assert api(guest, origin, path, {}, 401) == {"error": "login"}
    for path in (batch, batch + "/" + uuid4().hex + "/video"):
        assert api(guest, origin, path, status=401) == {"error": "login"}

    assert api(customer, origin, "/api/text-edit", {}, 400) == {"error": "text_input"}
    assert api(customer, origin, "/api/voice/transcribe", {}, 503) == {"error": "voice_offline"}
    assert api(customer, origin, batch, {}, 503) == {"error": "generation_offline"}


def check_books(origin, data):
    library = "/api/book-briefs"
    guest = build_opener()
    assert api(guest, origin, library, status=401) == {"error": "login"}

    first = build_opener(HTTPCookieProcessor(CookieJar()))
    second = build_opener(HTTPCookieProcessor(CookieJar()))
    owner = "book-owner@example.test"
    login(first, origin, data, owner, "book", "chamber-of-secrets")
    login(second, origin, data, "another-reader@example.test", "account")

    answers = {"volume": "chamber-of-secrets", "recipient": "gift", "hero": "Александра", "surname": "Звёздная",
               "role": "student", "appearance": "Светлая коса", "city": "Пермь", "country": "Россия", "character": "Любит карты",
               "hobbies": "Рисует", "strength": "Находчивость", "weakness": "Нетерпеливость",
               "mother": "Ира", "fatherSkip": "yes", "sisterSkip": "yes", "brother": "Макс", "house": "Когтевран"}
    photo = base64.b64encode(BOOK_JPEG).decode()
    payload = {"id": str(uuid4()), "owner": owner, "answers": answers,
               "files": [{"name": "Фото героя.jpg", "content": photo}]}
    saved_path = library + "/" + payload["id"]
    for invalid in [{"age": "24"}, {"age": ""}, {"appearance": None}, {"appearance": "   "},
                    {"appearance": "Я"*601}, {"role": "teacher"},
                    *({"role": "teacher", "age": age} for age in ("", " ", "0", "03", "-1", "3.5", "1234", "4 года", 4, None)), {"passport": "unexpected"}, {"surname": "А"*91}, {"volume": "missing"},
                    {"role": "pupil"}, {"city": " "}, {"country": "Я"*101}, {"hobbies": None}, {"strength": "Я"*901},
                    {"weakness": "a\x00b"}, {"mother": "Я"*121}, {"mother": ""}, {"motherSkip": "yes"},
                    {"father": "Иван"}, {"sisterSkip": "no"}, {"brother": ""}, {"house": ""}]:
        assert api(first, origin, library, {**payload, "answers": {**answers, **invalid}}, 400) == {"error": "book_answers"}
    for omitted in ("volume", "recipient", "hero", "appearance", "role", "city", "country", "hobbies", "character", "strength",
                    "weakness", "house", "mother", "fatherSkip", "sisterSkip", "brother"):
        incomplete = {key: value for key, value in answers.items() if key != omitted}
        assert api(first, origin, library, {**payload, "answers": incomplete}, 400) == {"error": "book_answers"}
    assert api(first, origin, library, {**payload, "files": [{"name": "bad.txt", "content": "YQ=="}]}, 400) == {"error": "book_files"}
    assert api(first, origin, library, {**payload, "price": -100}, 400) == {"error": "book_answers"}
    assert api(first, origin, library, {**payload, "files": [{"name": "Фото.pdf", "content": photo}]}, 400) == {"error": "book_files"}
    record = api(first, origin, library, payload)
    assert api(first, origin, library, payload) == record
    assert api(first, origin, library, {**payload, "answers": {**answers, "hero": "Другое имя"}}, 409) == {"error": "book_conflict"}
    assert api(first, origin, library, {**payload, "files": []}, 409) == {"error": "book_conflict"}
    assert api(second, origin, library, payload, 409) == {"error": "account_changed"}
    assert api(second, origin, saved_path, status=404) == {"error": "book_missing"}
    assert api(second, origin, library) == {"briefs": []}
    assert api(first, origin, "/api/orders") == {"orders": []}
    listed = api(first, origin, library)["briefs"][0]
    assert listed["id"] == record["id"] and listed["volume"] == answers["volume"] and listed["status"] == "new"
    stored = api(first, origin, saved_path)["answers"]
    assert all(stored[key] == value for key, value in answers.items())
    assert listed["hero"] == "Александра Звёздная"
    assert "age" not in stored
    other = {**answers, "role": "teacher", "age": "36", "appearance": "Я"*600,
             "recipient": "self", "mother": "", "motherSkip": "yes",
             "brother": "", "brotherSkip": "yes", "house": "Пусть выберет автор"}
    del other["surname"]
    second_payload = {"owner": owner, "id": str(uuid4()), "answers": other}
    saved = api(first, origin, library, second_payload)
    assert api(first, origin, library, second_payload) == saved
    teacher = api(first, origin, library + "/" + saved["id"])
    assert teacher["answers"]["age"] == "36" and teacher["answers"]["appearance"] == other["appearance"]
    assert teacher["hero"] == "Александра" and teacher["answers"]["role"] == "teacher"
    assert all(teacher["answers"][key + "Skip"] == "yes" for key in ("mother", "father", "sister", "brother"))
    return first, payload["id"]


def check_admin(origin, data, book_customer, book_id):
    customer_email = "book-owner@example.test"
    owner_cookies = CookieJar()
    administrator = build_opener(HTTPCookieProcessor(owner_cookies))
    customer = build_opener(HTTPCookieProcessor(CookieJar()))
    login(administrator, origin, data, ADMIN)
    login(customer, origin, data, "newspaper-owner@example.test")
    assert api(administrator, origin, "/api/orders") == {"orders": []}
    for client in (build_opener(), customer, administrator):
        session = api(client, origin, "/api/session")
        for path in ("/admin", "/admin/"):
            assert api(client, origin, path, status=404) == {"error": "missing"}
        if client is administrator:
            assert session["adminEntry"] == ADMIN_ENTRY
            for path in (ADMIN_ENTRY, ADMIN_ENTRY + "/"):
                with client.open(origin + path, timeout=5) as response:
                    page = response.read().decode()
                    assert 'data-mode="locked"' in page and 'id="customers"' not in page
        else:
            assert "adminEntry" not in session
            for path in (ADMIN_ENTRY, ADMIN_ENTRY + "/"):
                assert api(client, origin, path, status=404) == {"error": "missing"}
            for kind in ("authenticate/begin", "authenticate/finish", "register/begin", "register/finish", "logout"):
                assert api(client, origin, f"/api/admin/{kind}", {}, 404) == {"error": "missing"}
        for kind in ("customers", "customer", "order", "pdf", "brief", "books", "statistics", "book/source", "book/update", "book/pdf", "book/send"):
            assert api(client, origin, f"/api/admin/{kind}", {}, 404) == {"error": "missing"}
    assert api(administrator, origin, "/api/admin/authenticate/begin", {}, 404) == {"error": "admin_key_missing"}
    setup = "a" * 32
    expiry = int(time.time()) + 60
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db, db:
        db.execute("INSERT INTO settings VALUES ('admin_setup',?)", (f"{sha256(setup.encode()).hexdigest()}:{expiry}",))
    assert api(customer, origin, "/api/admin/register/begin", {"setup": setup}, 404) == {"error": "missing"}
    assert api(administrator, origin, "/api/admin/register/begin", {"setup": "b" * 32}, 403) == {"error": "admin_setup"}
    enrollment = api(administrator, origin, "/api/admin/register/begin", {"setup": setup})
    assert enrollment["options"]["authenticatorSelection"]["userVerification"] == "required"
    assert api(customer, origin, "/api/admin/register/finish", {"flow": enrollment["flow"], "credential": {}}, 404) == {"error": "missing"}
    assert api(administrator, origin, "/api/admin/register/finish", {"flow": enrollment["flow"], "credential": {}}, 400) == {"error": "admin_proof"}

    # The data-path checks use an isolated fixture. Browser coverage exercises WebAuthn end to end.
    token = "x" * 43
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db, db:
        db.execute("INSERT INTO admin_sessions VALUES (?,?,?)", (sha256(token.encode()).hexdigest(), ADMIN, expiry))
    customer_token = next(cookie.value for cookie in owner_cookies if cookie.name == "newspaper_session")
    headers = {"Cookie": f"dopustim_admin={token}; newspaper_session={customer_token}"}
    administrator.addheaders = list(headers.items())
    assert api(administrator, origin, "/admin", status=404) == {"error": "missing"}
    with administrator.open(origin + ADMIN_ENTRY, timeout=5) as response:
        csp = response.headers["Content-Security-Policy"]
        nonce = csp.split("'nonce-", 1)[1].split("'", 1)[0]
        assert response.headers["X-Robots-Tag"] == "noindex, nofollow"
        assert response.headers["Cache-Control"] == "no-store"
        assert f'nonce="{nonce}"' in response.read().decode()
    registry = api(administrator, origin, "/api/admin/customers", {"query": "BOOK-OWNER"})
    assert [row["email"] for row in registry["customers"]] == [customer_email]
    assert registry["totals"] == {"customers": 4, "newspapers": 0, "books": 2}
    card = api(administrator, origin, "/api/admin/customer", {"email": customer_email})
    assert len(card["briefs"]) == 2 and not card["orders"]
    book_keys = {"email": customer_email, "id": book_id}
    brief = api(administrator, origin, "/api/admin/brief", book_keys)
    assert brief["answers"]["character"] == "Любит карты" and brief["files"][0]["name"] == "Фото героя.jpg"
    queue = api(administrator, origin, "/api/admin/books", {"query": "АЛЕКСАНДРА", "status": "new"})
    assert queue["totals"]["new"] == 2 and {row["id"] for row in queue["orders"]} >= {book_id}
    by_surname = api(administrator, origin, "/api/admin/books", {"query": "ЗВЁЗДНАЯ"})
    assert [row["id"] for row in by_surname["orders"]] == [book_id]
    headers.update({"Content-Type": "application/json", "Origin": origin})
    source = Request(origin + "/api/admin/book/source", json.dumps({**book_keys, "position": 0}).encode(), headers)
    with administrator.open(source, timeout=5) as response:
        assert response.headers.get_content_type() == "image/jpeg" and response.read() == BOOK_JPEG
    customer_record = "/api/book-briefs/" + book_id
    update = "/api/admin/book/update"
    writing = {**book_keys, "version": brief["version"], "status": "in_progress", "gift_url": ""}
    work = api(administrator, origin, update, writing)
    assert api(book_customer, origin, customer_record)["status"] == "in_progress"
    send = "/api/admin/book/send"
    assert api(administrator, origin, send, {**book_keys, "version": work["version"]}, 400) == {"error": "book_mail_materials"}
    assert api(administrator, origin, update, writing, 409) == {"error": "book_stale"}
    ready = {**book_keys, "version": work["version"], "status": "ready", "gift_url": "https://gift.example.test/book"}
    assert api(administrator, origin, update, ready, 400) == {"error": "book_pdf_required"}
    assert api(book_customer, origin, customer_record + "/pdf", status=404) == {"error": "book_missing"}
    pdf = fixture_pdf()
    completed = api(administrator, origin, update, {**ready, "pdf": base64.b64encode(pdf).decode()})
    assert [entry["status"] for entry in completed["history"]] == ["new", "in_progress", "ready"]
    assert [item["id"] for item in api(administrator, origin, "/api/admin/books", {"status": "ready"})["orders"]] == [book_id]
    delivered = api(book_customer, origin, customer_record)
    assert delivered["status"] == "ready" and delivered["has_pdf"] and delivered["gift_url"] == ready["gift_url"]
    with book_customer.open(origin + customer_record + "/pdf", timeout=5) as response:
        assert response.headers.get_content_type() == "application/pdf" and response.read() == pdf
    assert api(customer, origin, customer_record + "/pdf", status=404) == {"error": "book_missing"}
    shipping = {**book_keys, "version": completed["version"]}
    dispatched = api(administrator, origin, send, shipping)
    assert dispatched["status"] == "sent" and dispatched["mail"]["state"] == "sent"
    assert api(administrator, origin, send, shipping) == dispatched
    assert [entry["status"] for entry in dispatched["history"]] == ["new", "in_progress", "ready", "sent"]
    letter = BytesParser(policy=policy.default).parsebytes(Path(data, f"book-delivery-{book_id}.eml").read_bytes())
    assert str(letter["To"]) == customer_email and not list(letter.iter_attachments())
    for mime in ("plain", "html"):
        body = letter.get_body(preferencelist=(mime,)).get_content()
        assert ready["gift_url"] not in body and origin + "/book?order=" + book_id in body
    assert api(book_customer, origin, customer_record)["status"] == "sent"

    jpeg = base64.b64encode(b"\xff\xd8\xff").decode()
    snapshot = {"owner": "newspaper-owner@example.test", "id": str(uuid4()), "theme": "christmas", "title": "Выпуск",
                "pages": [{"jpeg": jpeg, "alt": "Обложка", "text": "Статья"}], "pdf": base64.b64encode(pdf).decode()}
    notice = Path(data, f"newspaper-delivery-{snapshot['id']}.eml")
    notice.mkdir()
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
    assert api(customer, origin, "/api/orders/" + snapshot["id"])["pdf"] == snapshot["pdf"]
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db:
        state = db.execute("SELECT state FROM newspaper_mail_delivery WHERE id=?", (snapshot["id"],)).fetchone()
        assert state == ("failed",)
    notice.rmdir()
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
    captured = notice.read_bytes()
    mail = BytesParser(policy=policy.default).parsebytes(captured)
    assert str(mail["To"]) == snapshot["owner"] and not list(mail.iter_attachments())
    for mime in ("plain", "html"):
        body = mail.get_body(preferencelist=(mime,)).get_content()
        assert origin + "/newspaper?order=" + snapshot["id"] in body
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
    assert notice.read_bytes() == captured
    assert api(customer, origin, "/api/orders", {**snapshot, "title": "Изменённый выпуск"}, 409) == {"error": "order_conflict"}
    assert api(customer, origin, "/api/orders", {**snapshot, "price": -100}, 400) == {"error": "order"}
    keys = {"email": snapshot["owner"], "id": snapshot["id"]}
    assert api(administrator, origin, "/api/admin/order", keys)["page"] == snapshot["pages"][0]
    assert api(administrator, origin, "/api/admin/order", {**keys, "email": customer_email}, 404) == {"error": "admin_record"}
    assert api(administrator, origin, "/api/admin/order", {**keys, "page": -1}, 400) == {"error": "admin_query"}
    with administrator.open(Request(origin + "/api/admin/pdf", json.dumps(keys).encode(), headers), timeout=5) as response:
        assert response.headers.get_content_type() == "application/pdf"
        assert response.headers["Content-Disposition"].startswith("attachment;") and response.read() == pdf
    blocked = Request(origin + "/api/admin/customers", b"{}", {**headers, "Origin": "https://other.example.test"})
    try:
        administrator.open(blocked, timeout=5).close()
    except HTTPError as error:
        assert error.code == 403
    else:
        raise AssertionError("Admin data accepted a foreign origin")
    api(administrator, origin, "/api/admin/logout", {})
    assert api(administrator, origin, "/api/admin/customers", {}, 404) == {"error": "missing"}
    owner = api(administrator, origin, "/api/session")
    assert owner["email"] == ADMIN and owner["adminEntry"] == ADMIN_ENTRY

    # A full account sign-out must revoke both sessions on the server, even if a
    # request still carries the former cookie values in its explicit headers.
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db, db:
        db.execute("INSERT INTO admin_sessions VALUES (?,?,?)", (sha256(token.encode()).hexdigest(), ADMIN, int(time.time()) + 60))
    assert api(administrator, origin, "/api/admin/books", {})["totals"]["sent"] == 1
    api(administrator, origin, "/api/logout", {})
    assert api(administrator, origin, "/api/session")["email"] is None
    assert api(administrator, origin, ADMIN_ENTRY, status=404) == {"error": "missing"}
    assert api(administrator, origin, "/api/admin/books", {}, 404) == {"error": "missing"}

    return snapshot, delivered, pdf, customer


def check_backup(data, book_id, reader, before):
    newspaper, book, pdf, other = before
    source = Path(data, "demo.sqlite3")
    backup = Path(data, "backup.sqlite3")
    restored = Path(data, "restored")
    cli = [sys.executable, "-B", str(ROOT / "ops" / "backup-site.py")]

    # Readers pinned before creating these orders keep the new data in WAL. The
    # extra uncommitted row must not be captured by the independent backup process.
    assert Path(data, "demo.sqlite3-wal").stat().st_size > 0
    with closing(sqlite3.connect(source.as_uri() + "?immutable=1", uri=True)) as main_file:
        assert main_file.execute("SELECT COUNT(*) FROM orders").fetchone() == (0,)
    with closing(sqlite3.connect(source)) as pending:
        pending.execute("INSERT INTO customers VALUES ('pending@example.test', 1)")
        subprocess.run(cli + ["backup", source, backup], check=True, timeout=15)
        pending.rollback()
    if os.name == "posix":
        assert backup.stat().st_mode & 0o777 == 0o600
    assert not list(Path(data).glob("backup.sqlite3-*"))
    original = backup.read_bytes()
    subprocess.run(cli + ["restore", backup, restored, "--demo"], check=True, timeout=15)
    if os.name == "posix":
        assert restored.stat().st_mode & 0o777 == 0o700
    with closing(sqlite3.connect(restored / "demo.sqlite3")) as db:
        assert db.execute("SELECT COUNT(*) FROM customers WHERE email='pending@example.test'").fetchone() == (0,)
        assert db.execute("SELECT content FROM book_sources WHERE id=?", (book_id,)).fetchone() == (BOOK_JPEG,)
        timeline = db.execute("SELECT status FROM book_status_history WHERE id=? ORDER BY version", (book_id,))
        assert [row[0] for row in timeline] == ["in_progress", "ready", "sent"]
        assert db.execute("SELECT state FROM book_mail_delivery WHERE id=?", (book_id,)).fetchone() == ("sent",)

    for command, result in [
        (["backup", source, backup], "Already exists"),
        (["restore", backup, restored, "--demo"], "File exists"),
    ]:
        rejected = subprocess.run(cli + command, capture_output=True, text=True, timeout=15)
        already_exists = result in rejected.stderr or (os.name == "nt" and "[WinError 183]" in rejected.stderr)
        assert rejected.returncode != 0 and already_exists, rejected.stderr
    assert backup.read_bytes() == original
    corrupt = Path(data, "invalid.sqlite3")
    corrupt.write_bytes(b"This is not a database.")
    invalid = Path(data, "invalid-restore")
    rejected = subprocess.run(cli + ["restore", corrupt, invalid, "--demo"], capture_output=True, timeout=15)
    assert rejected.returncode != 0 and not invalid.exists()

    with running_demo(restored) as origin:
        # Both original sessions should still work against the restored database.
        assert api(reader, origin, "/api/session")["email"] == "book-owner@example.test"
        assert api(other, origin, "/api/session")["email"] == newspaper["owner"]
        library = "/api/book-briefs"
        record = library + "/" + book_id
        assert [item["id"] for item in api(reader, origin, library)["briefs"]].count(book_id) == 1
        saved = api(reader, origin, record)
        assert saved["status"] == "sent" and saved["gift_url"] == book["gift_url"] and saved["has_pdf"]
        with reader.open(origin + record + "/pdf", timeout=5) as response:
            assert response.headers.get_content_type() == "application/pdf" and response.read() == pdf
        assert api(other, origin, library) == {"briefs": []}
        for suffix in ("", "/pdf"):
            assert api(other, origin, record + suffix, status=404) == {"error": "book_missing"}
        paper = api(other, origin, "/api/orders/" + newspaper["id"])
        assert paper["pages"] == newspaper["pages"] and base64.b64decode(paper["pdf"]) == pdf
        assert api(reader, origin, "/api/orders/" + newspaper["id"], status=404) == {"error": "order_missing"}
    print("SQLite backup: committed WAL data, newspaper preview and both PDFs restored, order access isolated")


@contextmanager
def running_demo(data):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {key: value for key, value in os.environ.items() if key not in {"POLZA_API_KEY", "NEWSPAPER_CLAMD_SOCKET"}}
    env["NEWSPAPER_ADMIN_EMAIL"] = ADMIN
    args = [
        sys.executable, "-B", str(ROOT / "app" / "start-site.py"),
        "--demo", "--port", str(port), "--data", str(data),
    ]
    with subprocess.Popen(args, cwd=ROOT, env=env) as app:
        try:
            for _ in range(40):
                try:
                    with urlopen(origin + "/api/session", timeout=1) as response:
                        assert json.load(response) == {"email": None, "demo": True}
                    break
                except URLError:
                    if app.poll() is not None:
                        raise
                    time.sleep(0.15)
            else:
                raise RuntimeError("Application did not become ready")
            yield origin
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=5)


def check_view_access():
    """Local fixture with a disposable password. No deployment credentials."""
    from hashlib import pbkdf2_hmac
    from http.client import HTTPConnection
    import runpy
    from threading import Thread
    from unittest.mock import patch
    from urllib.parse import urlencode
    sys.path.insert(0, str(ROOT / "app"))
    try:
        import payments  # loaded lazily by the notification route
        app = runpy.run_path(str(ROOT / "app" / "start-site.py"))
    finally:
        sys.path.pop(0)
    origin = app["PUBLIC_STOREFRONT_ORIGIN"]
    with TemporaryDirectory() as data, patch.dict(os.environ, {
        "NEWSPAPER_SMTP_FROM": "test@example.test", "NEWSPAPER_SMTP_HOST": "localhost.invalid"
    }, clear=True), app["SiteServer"](0, Path(data), origin, False) as site:
        password = uuid4().hex
        salt = uuid4().bytes
        assert site.storefront_access and not site.storefront_access.check("local", password)
        with patch.dict(os.environ, {"INVOCATION_ID": uuid4().hex}):
            credential = Path(data) / app["VIEW_CREDENTIAL"]
            for contents in (None, "", "{", '["a", "b"]', '[null, 1]', '["a", "b", "c"]'):
                if contents is not None:
                    credential.write_text(contents, encoding="ascii")
                try:
                    app["StorefrontAccess"].from_service()
                except ValueError:
                    pass
                else:
                    raise AssertionError("Invalid viewer credential accepted")
                os.environ["CREDENTIALS_DIRECTORY"] = data
            credential.write_text(json.dumps([
                salt.hex(), pbkdf2_hmac("sha256", password.encode(), salt, 600_000).hex()
            ]), encoding="ascii")
            site.storefront_access = app["StorefrontAccess"].from_service()

        def request(path, status, form=None, cookie=""):
            headers = {"Host": site.host_header, "Cookie": cookie, "Origin": origin,
                       "Content-Type": "application/x-www-form-urlencoded"}
            with closing(HTTPConnection("127.0.0.1", site.server_port, timeout=5)) as http:
                http.request("POST" if form else "GET", path, urlencode(form) if form else None, headers)
                with http.getresponse() as reply:
                    assert reply.status == status, (path, reply.status)
                    assert reply.headers["Cache-Control"] == "no-store"
                    return reply.headers, reply.read().decode()

        thread = Thread(target=site.serve_forever)
        thread.start()
        try:
            for path in ("/", "/account", "/admin", ADMIN_ENTRY, "/books", "/newspaper", "/privacy", "/cookies"):
                headers, gate = request(path, 200)
                assert 'type="password"' in gate and 'Set-Cookie' not in headers
                assert 'NOTICE_STATE' not in gate and '12 часов' in gate and app['ACCESS_COOKIE'] in gate
                assert ('<details id="privacy" open>' in gate) == (path in ("/privacy", "/cookies"))
                assert '<script' not in gate and '/api/' not in gate and 'mailto:noreply@dopustim-story.ru' in gate
            assert json.loads(request("/api/session", 200)[1]) == {"demo": False, "locked": True}
            # A locked storefront may still have payments awaiting reconciliation.
            from unittest.mock import Mock
            gateway = site.payments = Mock()
            try:
                request("/api/crossword", 403, {"rows": "ignored"})
                request("/api/payments", 403, {"id": "ignored"})
                request("/api/payments/notifications", 403)
                with closing(HTTPConnection("127.0.0.1", site.server_port, timeout=5)) as http:
                    http.request("POST", "/api/payments/notifications", '{"event":"test","object":{"id":"fixture"}}',
                                 {"Host":site.host_header, "Content-Type":"application/json"})
                    with http.getresponse() as reply:
                        assert reply.status == 200, reply.status
                gateway.notify.assert_called_once()
            finally:
                site.payments = None
            request("/api/orders", 403)
            request("/access", 403, {"password": "incorrect"})
            headers, _ = request("/access", 303, {"password": password, "next": "/books"})
            assert headers["Location"] == "/books"
            cookie = headers["Set-Cookie"]
            assert all(flag in cookie for flag in ("Secure", "HttpOnly", "SameSite=Lax", "Path=/"))
            assert cookie.startswith(app["ACCESS_COOKIE"] + "=") and "Max-Age=43200" in cookie
            ticket = cookie.split(";", 1)[0]
            assert 'type="password"' in request("/", 200, cookie=ticket + "x")[1]
            page = request("/", 200, cookie=ticket)[1]
            assert "Пример книги" not in page and "Выбрать подарок" in page and "Читать отрывок" in page
            assert json.loads(request("/api/session", 200, cookie=ticket)[1])["email"] is None
            request("/api/orders", 401, cookie=ticket)
        finally:
            site.shutdown()
            thread.join()
    print("Viewing pass: protected pages, cookies, account isolation and readiness OK")


def check_release():
    check_view_access()
    private_terms = re.compile(
        r'polza\.ai|нейросет|искусственн\w* интеллект|\bИИ\b|Gemini|GigaAM|Grok Imagine|id="preview-notice"', re.I)
    with TemporaryDirectory(prefix="dopustim-release-") as data:
        with running_demo(data) as origin:
            for path in ("/", "/books", "/book", "/newspaper", "/account"):
                with urlopen(origin + path, timeout=5) as response:
                    csp = response.headers["Content-Security-Policy"]
                    scripts = csp.split("script-src ", 1)[1].split(";", 1)[0]
                    assert "'unsafe-inline'" not in scripts and "'sha256-" in scripts
                    assert "script-src-attr 'none'" in csp
                    assert "microphone=()" in response.headers["Permissions-Policy"]
                    assert not private_terms.search(response.read().decode()), path
            with urlopen(origin + "/", timeout=5) as response:
                page = response.read().decode("utf-8")
                # Scrolling introduces the three steps. The primary action skips to the catalogue.
                home_sections = ('id="gift-picker-title"', 'id="how-it-works"', 'id="gifts"',
                                 '<a class="gift-option" href="/newspaper"', '<a class="gift-option" href="/books"')
                assert page.count('<li class="gift-step">') == 3
                assert '<a class="home-action" href="#gifts">' in page
                section_order = [page.index(marker) for marker in home_sections]
                assert section_order == sorted(section_order)
                assert 'href="/account"' in page
                assert all(f'href="{path}"' in page for path in ("/oferta", "/privacy", "/consent", "/contacts", "/cookies", "/terms"))
                assert 'id="storefront"' not in page
                assert 'id="customer-account-template"' not in page
            with urlopen(origin + "/account", timeout=5) as response:
                page = response.read().decode("utf-8")
                assert 'id="customer-account-root"' in page
                assert re.search(r'data-logo="/assets/storefront/[0-9a-f]{64}\.webp"', page), "missing versioned account logo"
                assert 'data-scene="data:image/' in page
                assert 'account-shell' in page and 'id="private-admin-template"' not in page
                assert '"/privacy"' in page
                assert "fonts.googleapis.com" not in page and "fonts.gstatic.com" not in page
                security = response.headers["Content-Security-Policy"]
                assert "connect-src 'self'" in security and "font-src 'self' data:" in security
            legal = {
                "/terms": ("Пользовательское соглашение сайта", "Вход и материалы"),
                "/cookies": ("Cookie и данные браузера", "newspaper_session"),
                "/oferta": ("Публичная оферта", "пяти календарных дней"),
                "/privacy": ("Политика обработки персональных данных", "Доступ к материалам"),
                "/account-consent": ("Согласие на сохранение черновика", "30 суток"),
                "/consent": ("Согласия на обработку данных", "Использование изображения"),
                "/contacts": ("Реквизиты и контакты", "mailto:noreply@dopustim-story.ru"),
            }
            for path, (title, content) in legal.items():
                with urlopen(origin + path, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert response.headers["X-Robots-Tag"] == "noindex, nofollow"
                    assert "default-src 'none'" in response.headers["Content-Security-Policy"]
                    assert f"<h1>{title}</h1>" in page and content.lower() in page.lower()
                    assert not private_terms.search(page), path
                    if path != "/account-consent":
                        assert f'href="{path}" aria-current="page"' in page
                    assert 'gmail.com' not in page.lower()
                    if path in ("/cookies", "/terms", "/account-consent"):
                        assert 'href="/contacts"' in page
                    else:
                        assert 'mailto:noreply@dopustim-story.ru' in page
                    if path == "/contacts":
                        assert 'id="post"' in page and "10:00 до 19:00" in page and "МСК+2" in page
                    if path == "/oferta":
                        for term in ("24 часов", "365 дней", "Один раунд", "7 календарных дней", "/contacts#post"):
                            assert term in page, term
                    assert "<script" not in page and "<form" not in page and "{{" not in page
            for path, count in (("/books", 1), ("/newspaper", 2)):
                with urlopen(origin + path, timeout=5) as response:
                    navigation = re.findall(r'<nav class="data-links".*?</nav>', response.read().decode(), re.S)
                    assert len(navigation) == count
                    for links in navigation:
                        assert 'href="/privacy"' in links and 'href="/cookies"' in links
            with urlopen(origin + "/privacy", timeout=5) as response:
                assert 'id="account-close"' in response.read().decode()
            for path in ("/newspaper", "/newspaper-archive.html"):
                with urlopen(origin + path, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert "Советский Новый год" in page
                    assert "Рождество в Хогвартсе" in page
                    assert 'id="storefront"' in page
                    assert 'id="private-admin-template"' not in page and 'id="empty-registry"' not in page
                    assert 'id="gift-picker-title"' not in page
            titles = {
                "philosophers-stone": "Философский камень",
                "chamber-of-secrets": "Тайная комната",
                "prisoner-of-azkaban": "Узник Азкабана",
                "goblet-of-fire": "Кубок огня",
                "order-of-the-phoenix": "Орден Феникса",
                "half-blood-prince": "Принц-полукровка",
                "deathly-hallows": "Дары Смерти",
            }
            with urlopen(origin + "/books", timeout=5) as response:
                page = response.read().decode("utf-8")
                assert '<h1 id="book-shelf-title">' in page
                assert 'id="open-questionnaire" href="/book?volume=philosophers-stone"' in page
                assert 'id="book-workspace"' not in page
                shelf_volumes = re.findall(r'<button type="button" class="volume" data-key="([^"]+)"', page)
            assert shelf_volumes == list(titles), shelf_volumes
            for volume, title in titles.items():
                with urlopen(origin + "/book?volume=" + volume, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert 'id="book-workspace" hidden class=' in page
                    assert f'<title>Анкета для книги «{title}»' in page
            with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as pinned:
                pinned.execute("BEGIN")
                pinned.execute("SELECT COUNT(*) FROM orders").fetchone()
                book_customer, book_id = check_books(origin, data)
                check_legal_receipts(origin, data, book_customer, book_id)
                check_ai_access(origin, book_customer)
                before = check_admin(origin, data, book_customer, book_id)
                check_backup(data, book_id, book_customer, before)


if __name__ == "__main__":
    check_release()
