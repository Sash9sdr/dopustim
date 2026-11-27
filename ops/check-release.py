"""Exercise the catalog, book page and account storage in an isolated demo."""

from contextlib import closing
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
    return_path = "/book" if return_to == "book" else "/newspaper"
    if volume:
        return_path += "?volume=" + volume
    assert message["link"].startswith(origin + return_path + "#/login/")
    assert api(client, origin, "/api/login/verify", {"challenge": challenge, "code": message["code"]}) == {"email": email}


def check_books(origin, data):
    library = "/api/book-briefs"
    guest = build_opener()
    assert api(guest, origin, library, status=401) == {"error": "login"}

    first = build_opener(HTTPCookieProcessor(CookieJar()))
    second = build_opener(HTTPCookieProcessor(CookieJar()))
    owner = "book-owner@example.test"
    login(first, origin, data, owner, "book", "chamber-of-secrets")
    login(second, origin, data, "another-reader@example.test")

    answers = {"volume": "chamber-of-secrets", "recipient": "gift", "hero": "Александра", "age": "24", "character": "Любит карты",
               "occasion": "День рождения", "house": "Когтевран", "magic": "Понимать сов"}
    payload = {"id": str(uuid4()), "owner": owner, "answers": answers}
    saved_path = library + "/" + payload["id"]
    assert api(first, origin, library, {**payload, "answers": {**answers, "age": "121"}}, 400) == {"error": "book_answers"}
    assert api(first, origin, library, {**payload, "answers": {**answers, "volume": "missing"}}, 400) == {"error": "book_answers"}
    record = api(first, origin, library, payload)
    assert api(first, origin, library, payload) == record
    assert api(first, origin, library, {**payload, "answers": {**answers, "hero": "Другое имя"}}, 409) == {"error": "book_conflict"}
    assert api(second, origin, library, payload, 409) == {"error": "account_changed"}
    assert api(second, origin, saved_path, status=404) == {"error": "book_missing"}
    assert api(second, origin, library) == {"briefs": []}
    assert api(first, origin, "/api/orders") == {"orders": []}
    assert api(first, origin, library)["briefs"] == [{**record, "hero": answers["hero"], "volume": answers["volume"]}]
    stored = api(first, origin, saved_path)["answers"]
    assert all(stored[key] == value for key, value in answers.items())
    legacy = {key: value for key, value in answers.items() if key != "volume"}
    saved = api(first, origin, library, {**payload, "id": str(uuid4()), "answers": legacy})
    assert api(first, origin, library + "/" + saved["id"])["answers"]["volume"] == "philosophers-stone"


def check_admin(origin, data):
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
        for kind in ("customers", "customer", "order", "pdf", "brief"):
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
    brief = api(administrator, origin, "/api/admin/brief", {"email": customer_email, "id": card["briefs"][0]["id"]})
    assert brief["answers"]["character"] == "Любит карты"

    pdf = b"%PDF-1.4\n"
    jpeg = base64.b64encode(b"\xff\xd8\xff").decode()
    snapshot = {"owner": "newspaper-owner@example.test", "id": str(uuid4()), "theme": "christmas", "title": "Выпуск",
                "pages": [{"jpeg": jpeg, "alt": "Обложка", "text": "Статья"}], "pdf": base64.b64encode(pdf).decode()}
    assert api(customer, origin, "/api/orders", snapshot) == {"id": snapshot["id"]}
    keys = {"email": snapshot["owner"], "id": snapshot["id"]}
    assert api(administrator, origin, "/api/admin/order", keys)["page"] == snapshot["pages"][0]
    assert api(administrator, origin, "/api/admin/order", {**keys, "email": customer_email}, 404) == {"error": "admin_record"}
    assert api(administrator, origin, "/api/admin/order", {**keys, "page": -1}, 400) == {"error": "admin_query"}
    headers.update({"Content-Type": "application/json", "Origin": origin})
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
    env = {key: value for key, value in os.environ.items() if key != "POLZA_API_KEY"}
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
                assert "<h1>Выберите подарок</h1>" in page
                assert page.index('href="/books"') < page.index('href="/newspaper"')
                assert 'id="storefront"' not in page
            for path in ("/newspaper", "/newspaper-archive.html"):
                with urlopen(origin + path, timeout=5) as response:
                    page = response.read().decode("utf-8")
                    assert "Советский Новый год" in page
                    assert "Рождество в Хогвартсе" in page
                    assert 'id="storefront"' in page
                    assert 'id="private-admin-template"' not in page and 'id="empty-registry"' not in page
                    assert "<h1>Выберите подарок</h1>" not in page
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
                    assert 'id="book-workspace" class=' in page
                    assert f'<title>Анкета для книги «{title}»' in page
            check_books(origin, data)
            check_admin(origin, data)
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=5)
