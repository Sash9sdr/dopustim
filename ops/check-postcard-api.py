"""Regression checks for the local interactive postcard preview.

Run: python ops/check-postcard-api.py http://127.0.0.1:19278
Optionally pass another loopback origin for the non-demo storefront.
"""

import json
import re
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

GIFT = "https://example.com/dopustim-preview-gift?fixture=card"
THEMES = ("new-year", "owl", "birthday")
QUESTION = "Как назывался наш первый танец?"
ANSWER = "Огонёк"


def request(origin, path, status, data=None, method=None):
    assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", origin), origin
    encoded = None if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8")
    headers = {} if encoded is None else {"Content-Type": "application/json", "Origin": origin}
    req = Request(origin + path, data=encoded, headers=headers, method=method)
    try:
        response = urlopen(req, timeout=7)
    except HTTPError as exc:
        response = exc
    with response:
        assert response.code == status, (path, response.code, status)
        return response.read(), response.headers


def demo(origin):
    home, _ = request(origin, "/", 200)
    assert b'href="/postcard"' in home, "catalog has no postcard entry"
    for path in ("/newspaper", "/books"):
        request(origin, path, 200)
    sender, headers = request(origin, "/postcard", 200)
    assert len(sender) < 120_000
    assert "no-store" in headers["Cache-Control"]
    assert "noindex" in headers.get("X-Robots-Tag", "") or b"noindex" in sender

    for theme in THEMES:
        path = "/api/postcards/demo?theme=" + theme
        doc, _ = request(origin, path, 200)
        card = json.loads(doc)
        assert card["theme"] == theme and card["question"]
        assert "gift_url" not in card and "answer" not in card
        request(origin, "/postcard/demo?theme=" + theme, 200)

    payload = {
        "theme": "owl", "question": QUESTION, "answer": ANSWER,
        "message": "С днём рождения!", "gift_url": GIFT,
    }
    doc, headers = request(origin, "/api/postcards", 201, payload)
    assert "no-store" in headers["Cache-Control"]
    path = json.loads(doc)["path"]
    assert re.fullmatch(r"/postcard/[A-Za-z0-9_-]{20,}", path), path
    assert GIFT.encode() not in doc
    recipient, headers = request(origin, path, 200)
    assert GIFT.encode() not in recipient and ANSWER.encode() not in recipient
    assert "no-store" in headers["Cache-Control"]
    api = "/api" + path.replace("/postcard/", "/postcards/", 1)
    doc, headers = request(origin, api, 200)
    card = json.loads(doc)
    assert card["question"] == QUESTION and card["theme"] == "owl"
    assert card["message"] == payload["message"]
    assert GIFT.encode() not in doc and "answer" not in card
    assert "no-store" in headers["Cache-Control"]
    wrong, _ = request(origin, api + "/unlock", 422, {"answer": "не угадали"})
    assert GIFT.encode() not in wrong and "gift_url" not in json.loads(wrong)
    right, headers = request(origin, api + "/unlock", 200, {"answer": "  ОГОНЁК  "})
    assert json.loads(right)["gift_url"] == GIFT
    assert "no-store" in headers["Cache-Control"]
    # It remains unavailable through metadata even after a successful unlock.
    doc, _ = request(origin, api, 200)
    assert GIFT.encode() not in doc
    print("Demo: three themes, catalog, private metadata, wrong answer, successful reveal.")


def regular(origin):
    home, _ = request(origin, "/", 200)
    assert b'href="/postcard"' not in home, "demo CTA leaked into regular mode"
    request(origin, "/postcard", 404)
    request(origin, "/api/postcards/demo", 404)
    request(origin, "/api/postcards", 404, {})
    print("Regular storefront: postcard is hidden and the demo endpoints are off.")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    demo(sys.argv[1])
    if len(sys.argv) == 3:
        regular(sys.argv[2])