"""Exercise crawler-facing responses on loopback with disposable storefronts."""
from contextlib import closing, contextmanager
from decimal import Decimal
from hashlib import sha256
from html.parser import HTMLParser
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import runpy
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from urllib.parse import urljoin
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
import payments

app = runpy.run_path(str(ROOT / "app/start-site.py"))
ORIGIN = "https://dopustim-story.ru"
CATALOG = ("/", "/books", "/newspaper")
OCCASIONS = tuple("/gifts/" + slug for slug in (
    "birthday", "jubilee", "wedding", "anniversary", "mom", "february-14", "march-8", "new-year"))
PUBLIC = CATALOG + OCCASIONS
PRICES = {"/books": app["BOOK_PRICE_RUB"], "/newspaper": app["NEWSPAPER_PRICE_RUB"]}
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


class Page(HTMLParser):
    def __init__(self, headers, body):
        super().__init__()
        self.titles, self.descriptions, self.canonicals = [], [], []
        self.verification = {"google-site-verification": [], "yandex-verification": []}
        self.og, self.graphs, self.scripts = {}, [], []
        self.headings, self.occasions, self.choices, self.previews = [], [], [], []
        self.in_head = self.in_title = self.in_heading = self.in_index = self.gate = False
        self.preview = self.ld = None
        self.robots = headers.get_all("X-Robots-Tag", [])
        self.feed(body.decode())
        self.close()
        self.noindex = bool(re.search(r"\b(noindex|none)\b", " ".join(self.robots), re.I))

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = attrs.get("class", "").split()
        if tag == "head":
            self.in_head = True
        if tag == "script":
            self.scripts.append(attrs.get("type", "").lower())
            if self.scripts[-1] == "application/ld+json":
                self.ld = ""
        if tag == "h1":
            self.headings.append("")
            self.in_heading = True
        if tag == "form" and attrs.get("action") == "/access":
            self.gate = True
        if tag == "nav":
            self.in_index = "occasion-index" in classes and "hidden" not in attrs
        if tag == "a" and attrs.get("href") and "hidden" not in attrs:
            target = urljoin(ORIGIN, attrs["href"])
            if self.in_index:
                self.occasions.append(target)
            if "choose-edition" in classes:
                self.choices.append(target)
            if "edition-preview" in classes:
                self.preview = target
        if tag == "img" and self.preview and attrs.get("src") and attrs.get("alt", "").strip():
            self.previews.append(self.preview)
        if not self.in_head:
            return
        name, content = attrs.get("name", "").lower(), attrs.get("content", "").strip()
        prop = attrs.get("property", name).lower()
        if tag == "meta" and prop.startswith("og:"):
            self.og.setdefault(prop, []).append(content)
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
        if self.in_heading:
            self.headings[-1] += text.strip()
        if self.ld is not None:
            self.ld += text

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if tag == "head":
            self.in_head = False
        if tag == "h1":
            self.in_heading = False
        if tag == "nav":
            self.in_index = False
        if tag == "a":
            self.preview = None
        if tag == "script" and self.ld is not None:
            self.graphs.append(json.loads(self.ld))
            self.ld = None


def check_metadata(page, path):
    for prop in ("og:title", "og:description", "og:image", "og:url"):
        values = page.og.get(prop, [])
        assert len(values) == 1 and values[0], (path, prop, values)
    assert page.og["og:url"] == [ORIGIN + path], path
    assert page.og["og:image"][0].startswith(ORIGIN + "/"), path
    assert len(page.graphs) == 1, (path, "JSON-LD")
    data = page.graphs[0]
    assert data["@context"].rstrip("/") == "https://schema.org" and isinstance(data["@graph"], list), path
    nodes = {node["@type"]: node for node in data["@graph"]}
    if path == "/":
        assert {"WebSite", "Organization"} <= nodes.keys(), path
        assert sorted(page.occasions) == sorted(ORIGIN + key for key in OCCASIONS), page.occasions
    elif path in PRICES:
        offer = nodes["Service"]["offers"]
        assert offer["@type"] == "Offer" and offer["url"] == ORIGIN + path, path
        assert offer["priceCurrency"] == "RUB" and Decimal(str(offer["price"])) == PRICES[path], path
    else:
        assert {"Article", "BreadcrumbList"} <= nodes.keys(), path
        assert len(page.headings) == 1 and page.headings[0], (path, "heading")
        assert page.scripts == ["application/ld+json"], (path, page.scripts)
        assert page.previews, (path, "preview image and alt")
        assert page.choices and all(url in (ORIGIN + "/newspaper", ORIGIN + "/books")
                                    for url in page.choices), (path, page.choices)


def check_private(page, path):
    assert page.noindex and not any(page.verification.values()), (path, page.robots)
    assert not page.og and not page.graphs, (path, "private metadata")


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
            page = Page(headers, body)
            assert not page.gate, (mode, path, "gate")
            check_metadata(page, path)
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
            if path == "/gifts/birthday" + ORDER:
                assert status == 200, (mode, path, status)
            if status not in (401, 403, 404, 410):
                assert status == 200, (mode, path, status)
                check_private(Page(headers, body), path)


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
            if path in OCCASIONS:
                status, headers, body = request(path)
                if status in (401, 403, 404, 410):
                    continue
                page = Page(headers, body)
                assert status == 200 and page.gate, (origin, path, status)
            else:
                page = Page(*response_pair(request, path, "text/html"))
            check_private(page, path)


if __name__ == "__main__":
    check_public("open")
    check_public("pause")
    check_hidden(ORIGIN)
    check_hidden(app["PRIVATE_PREVIEW_ORIGIN"])
    check_hidden("http://127.0.0.1", demo=True)
    print("OK: robots, sitemap, metadata, structured data, occasions, private routes, open/pause/closed/preview/demo")
