"""Loopback-only postcard preview. No personal data is saved or sent by this module."""

from dataclasses import dataclass
from functools import cache
import hashlib
import hmac
from pathlib import Path
import re
import secrets
from threading import Lock
from time import monotonic
import unicodedata
from urllib.parse import urlsplit


TOKEN = re.compile(r"[A-Za-z0-9_-]{32}")
THEMES = {
    "new-year": ("Зимой и летом одним цветом. Что это за дерево?", "ёлка",
                 "Этой зимой меня больше всего радует, что ты рядом."),
    "owl": ("Какая птица принесла это письмо?", "сова",
            "Письмо добиралось всю ночь. Слышишь шорох крыльев?"),
    "birthday": ("Что задувают на праздничном торте?", "свечи",
                 "С днём рождения! Пусть для хороших сюрпризов всегда находится повод."),
}
MAX_CARDS = 512
MAX_AGE = 24 * 3600
MAX_TRIES = 8
COOLDOWN = 60


def check_text(value, field, limit, required=True):
    if not isinstance(value, str) or len(value) > limit:
        raise PostcardError(400, "postcard_" + field)
    if any(unicodedata.category(c) in {"Cc", "Cs"} and c not in "\r\n\t" for c in value):
        raise PostcardError(400, "postcard_" + field)
    value = value.strip()
    if required and not value:
        raise PostcardError(400, "postcard_" + field)
    return value


def normalized(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().replace("ё", "е").split())


def gift_link(value):
    value = check_text(value, "gift_url", 2048)
    try:
        # Never inspect, visit, unfurl or redirect to a submitted URL.
        link = urlsplit(value)
        host = link.hostname
        port = link.port
        if (link.scheme != "https" or not host or link.username is not None or link.password is not None
                or "\\" in value or any(c.isspace() or unicodedata.category(c).startswith("C") for c in value)
                or port == 0 or "%" in host):
            raise ValueError
        host.encode("idna")
    except (ValueError, UnicodeError):
        raise PostcardError(400, "postcard_gift_url") from None
    return value


class PostcardError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)


@dataclass
class Card:
    theme: str
    question: str
    message: str
    checksum: bytes
    url: str
    expires: float
    tries: int = 0
    retry_at: float = 0


class DemoPostcards:
    """Short-lived server process memory. No account DB, mail, payment or outside fetch."""
    def __init__(self):
        self.cards = {}
        self.lock = Lock()
        self.key = secrets.token_bytes(32)
        self.samples = {
            theme: Card(theme, q, m, self.proof("demo:" + theme, a),
                        "/postcard/sample-gift", float("inf"))
            for theme, (q, a, m) in THEMES.items()
        }

    def proof(self, token, answer):
        return hmac.digest(self.key, token.encode("ascii") + b"\0" + normalized(answer).encode(), hashlib.sha256)

    def create(self, data):
        theme = data.get("theme")
        if not isinstance(theme, str) or theme not in THEMES:
            raise PostcardError(400, "postcard_theme")
        question = check_text(data.get("question"), "question", 300)
        answer = check_text(data.get("answer"), "answer", 120)
        message = check_text(data.get("message", ""), "message", 600, required=False)
        url = gift_link(data.get("gift_url"))
        with self.lock:
            now = monotonic()
            self.cards = {k: v for k, v in self.cards.items() if v.expires > now}
            if len(self.cards) >= MAX_CARDS:
                raise PostcardError(429, "postcard_capacity")
            token = secrets.token_urlsafe(24)
            self.cards[token] = Card(theme, question, message, self.proof(token, answer), url, now + MAX_AGE)
        return {"path": "/postcard/" + token}

    def find(self, token, theme):
        if token == "demo":
            if theme not in THEMES:
                raise PostcardError(404, "postcard_missing")
            return self.samples[theme], "demo:" + theme
        card = self.cards.get(token)
        if card is None or card.expires <= monotonic():
            self.cards.pop(token, None)
            raise PostcardError(404, "postcard_missing")
        return card, token

    def metadata(self, token, theme):
        with self.lock:
            card, _ = self.find(token, theme)
            public = {"theme": card.theme, "question": card.question, "message": card.message}
            if token == "demo":
                public["demo_answer"] = THEMES[theme][1]
            return public

    def unlock(self, token, theme, value):
        answer = check_text(value, "answer", 120)
        with self.lock:
            card, scope = self.find(token, theme)
            now = monotonic()
            if now < card.retry_at:
                raise PostcardError(429, "postcard_attempts")
            if card.retry_at:
                card.tries = 0
                card.retry_at = 0
            if not hmac.compare_digest(card.checksum, self.proof(scope, answer)):
                card.tries += 1
                if card.tries >= MAX_TRIES:
                    card.retry_at = now + COOLDOWN
                    raise PostcardError(429, "postcard_attempts")
                raise PostcardError(422, "postcard_answer")
            card.tries = 0
            return {"gift_url": card.url}


@cache
def page():
    return Path(__file__).with_name("postcard.html").read_bytes()


@cache
def sample_gift():
    return """<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="theme-color" content="#441726">
<title>Вечер для двоих | Допустим</title><style>
@font-face{font-family:Onest;src:url(/assets/storefront/697f0d1e15b2c2f507d850269f7bd85a6d337ec5265aa12a55e6c56e53b1d0dd.woff2)}@font-face{font-family:Cormorant;src:url(/assets/storefront/b5bfac5bc8aa35b769bfb7a615cc65dfc4b8e71fa57b9ee057aa3ed2bcd70ca4.woff2);font-weight:600}
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;color:#381625;background:#481624;font:16px/1.5 Onest,system-ui,sans-serif}
article{width:min(100%,630px);text-align:center;position:relative;padding:clamp(28px,6vw,65px) 25px;background:#fcf1d8;outline:1px solid #a68b66;outline-offset:-10px}
.mark{font:2rem Georgia,serif;color:#8a3649}.k{font-size:.75rem;letter-spacing:.13em;text-transform:uppercase}
h1{font:600 clamp(2.75rem,8vw,5.25rem)/.94 Cormorant,Georgia,serif;letter-spacing:-.05em;margin:28px 0 20px}
p{max-width:31ch;margin:1em auto}.note{font-size:.85rem;color:#664b4d}a{display:inline-flex;align-items:center;min-height:44px;margin:0 .35rem;padding:8px 4px;color:#772744;text-underline-offset:4px}a:focus-visible{outline:2px solid currentColor}</style></head>
<body><article><span aria-hidden="true" class="mark">✧</span><p class="k">Допустим · Демо-сертификат</p><h1>Вечер<br>для двоих</h1>
<p>С тебя фильм, с меня ужин. Телефоны оставим в прихожей.</p><p class="note">Это образец, обменять его нельзя. В вашей открытке вместо него откроется подарок по вашей ссылке.</p>
<a href="/postcard">Создать свою открытку</a> <a href="/#gifts">К каталогу подарков</a></article></body></html>""".encode("utf-8")

