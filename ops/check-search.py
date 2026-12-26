"""Exercise crawler-facing responses on loopback with disposable storefronts."""
from contextlib import closing, contextmanager
from hashlib import sha256
from html.parser import HTMLParser
from http.client import HTTPConnection
import os
from pathlib import Path
import re
import runpy
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
import payments

app = runpy.run_path(str(ROOT / "app/start-site.py"))
ORIGIN = "https://dopustim-story.ru"
PUBLIC = ("/", "/books", "/newspaper")
BOTS = ("Googlebot", "YandexBot")
ORDER = "?order=00000000-0000-4000-8000-000000000001"
PRIVATE = ("/account", "/login", "/admin", app["ADMIN_ENTRY"], "/gift", "/book-gift",
           "/book" + ORDER, "/newspaper?order=", "/newspaper-archive.html" + ORDER,
           *(path + ORDER for path in PUBLIC))


@contextmanager
def storefront(mode="closed", origin=ORIGIN, demo=False):
    settings = dict(NEWSPAPER_SMTP_FROM="mail@example.test", NEWSPAPER_SMTP_HOST="mail.invalid",
                    NEWSPAPER_ADMIN_EMAIL="admin@example.test", DOPUSTIM_PUBLIC_LAUNCH=mode)
    if mode in ("open", "pause"):
        # Same launch checks as check-launch-switch, with no external merchant requests.
        offer = app["site_templates"](selling=True)[6]["/oferta"]
        settings.update(DOPUSTIM_PAYMENT_MODE="live", DOPUSTIM_CHECKOUT_OPEN="1" if mode == "open" else "0",
                        DOPUSTIM_APPROVED_OFFER=sha256(offer).hexdigest(), YOOKASSA_SHOP_ID="1527627",
                        YOOKASSA_SECRET_KEY="live_" + "fixture" * 4, DOPUSTIM_VAT_CODE="1",
                        DOPUSTIM_BOOK_SUBJECT="service", DOPUSTIM_NEWSPAPER_SUBJECT="service")
    with TemporaryDirectory() as data, patch.dict(os.environ, settings, clear=True), \
            patch.object(payments, "YooKassa") as merchant:
        merchant.return_value.call.return_value = dict(account_id="1527627", test=False, status="enabled",
                                                       fiscalization_enabled=True)
        with app["SiteServer"](0, Path(data), origin, demo) as site:
            def request(path, method="GET"):
                with closing(HTTPConnection("127.0.0.1", site.server_port, timeout=8)) as http:
                    http.request(method, path, headers={"Host": site.host_header})
                    with http.getresponse() as response:
                        return response.status, response.headers, response.read()

            thread = Thread(target=site.serve_forever, args=(.015,), daemon=True)
            thread.start()
            try:
                yield request
            finally:
                site.shutdown()
                thread.join()


class Head(HTMLParser):
    def __init__(self, headers, body):
        super().__init__()
        self.titles, self.descriptions, self.canonicals = [], [], []
        self.verification = {"google-site-verification": [], "yandex-verification": []}
        self.in_title = False
        self.robots = headers.get_all("X-Robots-Tag", [])
        self.feed(body.partition(b"</head>")[0].decode())
        self.close()
        self.noindex = bool(re.search(r"\b(noindex|none)\b", " ".join(self.robots), re.I))

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        name, content = attrs.get("name", "").lower(), attrs.get("content", "").strip()
        if tag == "title":
            self.titles.append("")
            self.in_title = True
        if tag == "link" and "canonical" in attrs.get("rel", "").lower().split():
            self.canonicals.append(attrs.get("href"))
        if tag == "meta" and name == "description":
            self.descriptions.append(content)
        if tag == "meta" and name in self.verification:
            self.verification[name].append(content)
        if tag == "meta" and name in ("robots", "googlebot", "yandex", "yandexbot"):
            self.robots.append(content)

    def handle_data(self, text):
        if self.in_title:
            self.titles[-1] += text.strip()

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False


def response_pair(request, path, *types):
    status, headers, body = request(path)
    assert status == 200 and headers.get_content_type() in types, (path, status, headers.get_content_type())
    status, head, empty = request(path, "HEAD")
    assert status == 200 and not empty, ("HEAD", path, status)
    for key in ("Content-Type", "Content-Length", "X-Robots-Tag"):
        assert head.get_all(key) == headers.get_all(key), ("HEAD", path, key, head.get_all(key), headers.get_all(key))
    assert int(head["Content-Length"]) == len(body), ("HEAD", path, "length")
    return headers, body


def check_public(mode):
    with storefront(mode) as request:
        _, body = response_pair(request, "/robots.txt", "text/plain")
        robots = RobotFileParser()
        robots.parse(body.decode().splitlines())
        assert robots.site_maps() == [ORIGIN + "/sitemap.xml"], robots.site_maps()

        _, body = response_pair(request, "/sitemap.xml", "application/xml", "text/xml")
        tree = ElementTree.fromstring(body)
        ns = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
        assert tree.tag == ns + "urlset" and len(tree) == len(PUBLIC)
        urls = [node.text for node in tree.findall(f"{ns}url/{ns}loc")]
        assert sorted(urls) == sorted(ORIGIN + path for path in PUBLIC), urls

        titles, descriptions = set(), set()
        for path in PUBLIC:
            for bot in BOTS:
                assert robots.can_fetch(bot, ORIGIN + path), (mode, bot, path)
            headers, body = response_pair(request, path, "text/html")
            assert b'action="/access"' not in body, (mode, path, "gate")
            page = Head(headers, body)
            assert not page.noindex and page.canonicals == [ORIGIN + path], (mode, path, page.robots, page.canonicals)
            assert len(page.titles) == len(page.descriptions) == 1, (mode, path, "metadata")
            assert page.titles[0] and page.descriptions[0], (mode, path, "empty metadata")
            for name, tags in page.verification.items():
                assert len(tags) == int(path == "/") and all(tags), (mode, path, name)
            titles.update(page.titles)
            descriptions.update(page.descriptions)
        assert len(titles) == len(descriptions) == len(PUBLIC), (mode, "duplicate metadata")
        for path in PRIVATE + (("/book",) if mode == "open" else ()):
            status, headers, body = request(path)
            if status not in (401, 403, 404, 410):
                page = Head(headers, body)
                assert status == 200 and page.noindex, (mode, path, status)
                assert not any(page.verification.values()), (mode, path, "verification")


def check_hidden(origin, demo=False):
    with storefront(origin=origin, demo=demo) as request:
        _, body = response_pair(request, "/robots.txt", "text/plain")
        robots = RobotFileParser()
        robots.parse(body.decode().splitlines())
        assert not robots.site_maps(), origin
        assert re.search(rb"^Disallow:\s*/\s*$", body, re.I | re.M), origin
        for method in ("GET", "HEAD"):
            status, _, _ = request("/sitemap.xml", method)
            assert status in (401, 403, 404, 410), (origin, method, "map", status)
        for path in PUBLIC:
            for bot in BOTS:
                assert not robots.can_fetch(bot, origin + path), (origin, bot, path)
            headers, body = response_pair(request, path, "text/html")
            page = Head(headers, body)
            assert page.noindex and not any(page.verification.values()), (origin, path)


if __name__ == "__main__":
    check_public("open")
    check_public("pause")
    check_hidden(ORIGIN)
    check_hidden(app["PRIVATE_PREVIEW_ORIGIN"])
    check_hidden("http://127.0.0.1", demo=True)
    print("OK: robots, sitemap, public metadata, private routes, open/pause/closed/preview/demo")
