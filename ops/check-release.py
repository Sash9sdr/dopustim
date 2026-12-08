"""Exercise the catalog, book page and account storage in an isolated demo."""

from contextlib import closing
from email import policy
from email.parser import BytesParser
from http.cookiejar import CookieJar
import base64
from hashlib import sha256
import json
import os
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

ADMIN = "owner@example.test"
BOOK_JPEG = b"\xff\xd8\xff\xe0\x00\x02\xff\xd9"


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
    assert api(client, origin, "/api/login/verify", {"challenge": challenge, "code": message["code"]}) == {"email": email}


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

    answers = {"volume": "chamber-of-secrets", "recipient": "gift", "hero": "Александра", "age": "24", "character": "Любит карты",
               "occasion": "День рождения", "house": "Когтевран", "magic": "Понимать сов"}
    photo = base64.b64encode(BOOK_JPEG).decode()
    payload = {"id": str(uuid4()), "owner": owner, "answers": answers,
               "files": [{"name": "Фото героя.jpg", "content": photo}]}
    saved_path = library + "/" + payload["id"]
    assert api(first, origin, library, {**payload, "answers": {**answers, "age": "121"}}, 400) == {"error": "book_answers"}
    assert api(first, origin, library, {**payload, "answers": {**answers, "volume": "missing"}}, 400) == {"error": "book_answers"}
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
    legacy = {key: value for key, value in answers.items() if key != "volume"}
    saved = api(first, origin, library, {"owner": owner, "id": str(uuid4()), "answers": legacy})
    assert api(first, origin, library + "/" + saved["id"])["answers"]["volume"] == "philosophers-stone"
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
        with client.open(origin + "/admin", timeout=5) as response:
            page = response.read().decode()
            assert 'id="use-passkey"' in page and 'id="customers"' not in page
        for kind in ("customers", "customer", "order", "pdf", "brief", "books", "book/source", "book/update", "book/pdf", "book/send"):
            assert api(client, origin, f"/api/admin/{kind}", {}, 404) == {"error": "missing"}
    assert api(administrator, origin, "/api/admin/authenticate/begin", {}, 404) == {"error": "admin_key_missing"}
    setup = "a" * 32
    expiry = int(time.time()) + 60
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db, db:
        db.execute("INSERT INTO settings VALUES ('admin_setup',?)", (f"{sha256(setup.encode()).hexdigest()}:{expiry}",))
    assert api(customer, origin, "/api/admin/register/begin", {"setup": setup}, 403) == {"error": "admin_setup"}
    assert api(administrator, origin, "/api/admin/register/begin", {"setup": "b" * 32}, 403) == {"error": "admin_setup"}
    enrollment = api(administrator, origin, "/api/admin/register/begin", {"setup": setup})
    assert enrollment["options"]["authenticatorSelection"]["userVerification"] == "required"
    assert api(customer, origin, "/api/admin/register/finish", {"flow": enrollment["flow"], "credential": {}}, 403) == {"error": "admin_setup"}
    assert api(administrator, origin, "/api/admin/register/finish", {"flow": enrollment["flow"], "credential": {}}, 400) == {"error": "admin_proof"}

    # The data-path checks use an isolated fixture. Browser coverage exercises WebAuthn end to end.
    token = "x" * 43
    with closing(sqlite3.connect(Path(data, "demo.sqlite3"))) as db, db:
        db.execute("INSERT INTO admin_sessions VALUES (?,?,?)", (sha256(token.encode()).hexdigest(), ADMIN, expiry))
    customer_token = next(cookie.value for cookie in owner_cookies if cookie.name == "newspaper_session")
    headers = {"Cookie": f"dopustim_admin={token}; newspaper_session={customer_token}"}
    administrator.addheaders = list(headers.items())
    with administrator.open(origin + "/admin", timeout=5) as response:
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
    pdf = b"%PDF-1.4\n"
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
    assert str(letter["To"]) == customer_email and "Книга для печати.pdf" == next(letter.iter_attachments()).get_filename()
    assert next(letter.iter_attachments()).get_payload(decode=True) == pdf
    plain = letter.get_body(preferencelist=("plain",)).get_content()
    assert ready["gift_url"] in plain and origin + "/book?order=" + book_id in plain
    assert api(book_customer, origin, customer_record)["status"] == "sent"

    jpeg = base64.b64encode(b"\xff\xd8\xff").decode()
    snapshot = {"owner": "newspaper-owner@example.test", "id": str(uuid4()), "theme": "christmas", "title": "Выпуск",
                "pages": [{"jpeg": jpeg, "alt": "Обложка", "text": "Статья"}], "pdf": base64.b64encode(pdf).decode()}
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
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
    assert api(administrator, origin, "/api/session")["email"] == ADMIN


root = Path(__file__).resolve().parents[1]
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
origin = f"http://127.0.0.1:{port}"

with TemporaryDirectory(prefix="dopustim-release-") as data:
    env = {key: value for key, value in os.environ.items() if key not in {"POLZA_API_KEY", "NEWSPAPER_CLAMD_SOCKET"}}
    env["NEWSPAPER_ADMIN_EMAIL"] = ADMIN
    args = [
        sys.executable, "-B", str(root / "app" / "start-site.py"),
        "--demo", "--port", str(port), "--data", data,
    ]
    with subprocess.Popen(args, cwd=root, env=env) as app:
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

            with urlopen(origin + "/", timeout=5) as response:
                page = response.read().decode("utf-8")
                home_sections = ('id="gift-picker-title"', 'id="how-it-works"', 'id="gifts"',
                                 'href="/newspaper#archive"', 'href="/books"')
                section_order = [page.index(marker) for marker in home_sections]
                assert section_order == sorted(section_order)
                assert 'href="/account"' in page
                assert all(f'href="{path}"' in page for path in ("/oferta", "/privacy", "/consent", "/contacts"))
                assert 'id="storefront"' not in page
                assert 'id="customer-account-template"' not in page
            with urlopen(origin + "/account", timeout=5) as response:
                page = response.read().decode("utf-8")
                assert 'id="customer-account-root"' in page
                assert 'data-logo="data:image/' in page and 'data-scene="data:image/' in page
                assert 'account-shell' in page and 'id="private-admin-template"' not in page
                assert '"/privacy"' in page
            legal = {
                "/oferta": ("Публичная оферта", "пяти календарных дней"),
                "/privacy": ("Политика обработки персональных данных", "Polza.ai"),
                "/consent": ("Согласия на обработку данных", "Использование изображения"),
                "/contacts": ("Реквизиты и контакты", "mailto:Dopustim.ustory@gmail.com"),
            }
            for path, (title, content) in legal.items():
                with urlopen(origin + path, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert response.headers["X-Robots-Tag"] == "noindex, nofollow"
                    assert "default-src 'none'" in response.headers["Content-Security-Policy"]
                    assert f"<h1>{title}</h1>" in page and content.lower() in page.lower()
                    assert f'href="{path}" aria-current="page"' in page
                    assert "<script" not in page and "<form" not in page and "{{" not in page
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
                assert "<h1" in page and "Выберите книгу" in page
                assert 'id="book-workspace"' not in page
                assert [page.index(f'data-key="{key}"') for key in titles] == sorted(page.index(f'data-key="{key}"') for key in titles)
            for volume, title in titles.items():
                with urlopen(origin + "/book?volume=" + volume, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert 'id="book-workspace" hidden class=' in page
                    assert f'<title>Анкета для книги «{title}»' in page
            book_customer, book_id = check_books(origin, data)
            check_ai_access(origin, book_customer)
            check_admin(origin, data, book_customer, book_id)
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=5)
