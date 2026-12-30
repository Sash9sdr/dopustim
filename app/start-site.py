"""Local server for the newspaper site, its email sign-in and private archive."""

import argparse
from array import array
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import date, datetime, time as wall_time, timedelta
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from functools import cache
from hashlib import pbkdf2_hmac, sha256
import hmac
from html import escape
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import smtplib
import socket
import sqlite3
import ssl
import sys
import threading
import time
from typing import NamedTuple
from urllib.parse import parse_qs, quote, urlencode, urlsplit
import wave
from zoneinfo import ZoneInfo
from admin_passkey import ADMIN_SESSION_AGE, SCHEMA as ADMIN_SCHEMA, AdminPasskeys, AdminPassword, PasskeyError
from newspaper_video import BATCH_LIMIT, CLIP_LIMIT, IDENTIFIER, VideoError, VideoQueue
from newspaper_text import TextEditError, local_edition


SITE = Path(__file__).with_name("newspaper-archive.html")
STOREFRONT_ASSETS = SITE.parent / "assets" / "storefront"
STOREFRONT_MIME = {
    "webp": "image/webp", "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
    "avif": "image/avif", "svg": "image/svg+xml", "gif": "image/gif", "woff": "font/woff",
    "woff2": "font/woff2", "otf": "font/otf", "ttf": "font/ttf", "js": "text/javascript",
}
STOREFRONT_NAME = re.compile(r"[a-f0-9]{64}\.(" + "|".join(STOREFRONT_MIME) + ")")
STOREFRONT_PREFIX = "/assets/storefront/"
STOREFRONT_REFERENCE = re.compile(STOREFRONT_PREFIX.encode() + b"(" + STOREFRONT_NAME.pattern.encode() + rb")(?![A-Za-z0-9_.-])")
PUBLIC_STOREFRONT_ORIGIN = "https://dopustim-story.ru"


# Editor-written guides. The same records drive visible navigation, the
# sitemap and the page head. No form answers or order data are used here.
class Occasion(NamedTuple):
    label: str
    heading: str
    accent: str
    edition: str
    intro: str
    excerpt: str
    prompts: tuple
    delivery: str
    related: tuple


OCCASIONS = {
    "/gifts/birthday": Occasion(
        "День рождения", "Газета в подарок", "на день рождения", "christmas",
        "Какой случай друзья вспоминают на каждом дне рождения? Начните выпуск с этой истории, добавьте фото именинника и дайте слово очевидцам.",
        "В субботу Саша снова вышел за хлебом. Вернулся с хлебом, велосипедом и приглашением на свадьбу. За подробностями мы обратились к соседу по очереди.",
        ("С какой фразы обычно начинается эта история?", "Что на самом деле произошло за кадром любимого снимка?",
         "Как бы именинник сам озаглавил статью о себе?"),
        "Спрячьте первую полосу в меню праздничного ужина. Попросите друга прочитать вслух начало статьи, а именинника — рассказать, чем всё закончилось.",
        ("jubilee", "mom", "new-year")),
    "/gifts/jubilee": Occasion(
        "Юбилей", "Семейная газета", "на юбилей", "soviet-new-year",
        "На 50, 60 или 70 лет можно собрать семейную хронику в трёх снимках. Выберите кадр из юности, поворотный момент и фотографию, которую сделали совсем недавно.",
        "В 1976 году во дворе появилась первая вишня. Сегодня деревьев уже семь, а за пирогами по-прежнему едут к тому, кто тогда держал лопату.",
        ("Где сделан самый старый снимок и что осталось за его краем?", "Какое увлечение юбиляра передалось детям или внукам?",
         "Какие домашние слова можно загадать в семейном кроссворде?"),
        "Распечатайте несколько экземпляров к застолью. Если добавите в анкете кроссворд, можно устроить турнир между поколениями. Для каждой подсказки заранее приготовьте ответ.",
        ("birthday", "anniversary", "mom")),
    "/gifts/wedding": Occasion(
        "Свадьба", "Газета в подарок", "на свадьбу", "christmas",
        "Соберите свадебный выпуск глазами друзей. Одни помнят первое свидание, другие были рядом в день предложения. Вместе получится история пары до того самого «да».",
        "Первыми о помолвке узнали две утки на городском пруду. Следом позвонили родителям. Утки от комментариев отказались.",
        ("Кто познакомил молодожёнов и что тогда подумал?", "В какой момент друзьям стало ясно, что это всерьёз?",
         "Какое общее приключение гости желают паре в первый год?"),
        "Оставьте по экземпляру на столиках гостей. Предложите на полях написать короткий прогноз для пары. В конце вечера соберите газеты и передайте молодожёнам.",
        ("anniversary", "february-14", "new-year")),
    "/gifts/anniversary": Occasion(
        "Годовщина", "Подарок на годовщину", "вашей свадьбы", "soviet-new-year",
        "Одно знакомство часто живёт в двух версиях. Соберите воспоминания обоих супругов, подберите фото тогда и сейчас и подарите им газету о том, как всё начиналось.",
        "Он уверен, что первым предложил встретиться. Она хранит билет в кино с его номером телефона. О том, что фильм был ужасный, оба говорят в один голос.",
        ("Как каждый из двоих помнит первую встречу?", "Какое маленькое правило есть только у этой семьи?",
         "Что на сегодняшней фотографии сразу узнали бы молодожёны?"),
        "Если готовите сюрприз для родителей, попросите каждого отдельно рассказать про одно и то же событие. За ужином прочитайте обе версии, а потом подарите ссылку на полный выпуск.",
        ("wedding", "february-14", "jubilee")),
    "/gifts/mom": Occasion(
        "День матери", "Книга в подарок", "для мамы", "book",
        "На День матери подарите маме главную роль в волшебной истории. Вспомните, что она любит делать для себя, какую шутку повторяет и в чём ей нет равных.",
        "Ученики боялись опоздать к новой преподавательнице. Зря. Она и сама пришла на семь минут позже, потому что по дороге учила старый портрет улыбаться.",
        ("Как описать её внешность, чтобы вы узнали маму даже на рисунке?", "Какой предмет она могла бы преподавать в школе волшебства?",
         "Какая привычка помогла бы ей найти выход из тайной комнаты?"),
        "Напишите от руки приглашение на первый урок и вложите в него первую страницу книги. В выходной почитайте вслух вместе. Так у мамы будет и история, и время с вами.",
        ("march-8", "birthday", "jubilee")),
    "/gifts/february-14": Occasion(
        "14 февраля", "Книга о любимом человеке", "на 14 февраля", "book",
        "Вместо подписи на валентинке придумайте для любимого человека целое приключение. Подскажите автору детали, которые узнаете только вы двое.",
        "Карта обещала привести его к самому дорогому месту в городе. Он ждал башню, может быть, сокровищницу. Стрелка упрямо показывала на вторую скамейку у трамвайной остановки.",
        ("Какая мелочь напоминает вам о первом свидании?", "Что герой всегда берёт с собой, даже выходя за кофе на соседнюю улицу?",
         "Какой смелый поступок однажды вас покорил?"),
        "Оставьте валентинку там, где её найдёт только ваш человек. Когда он откроет конверт, отправьте подарочную ссылку. Если до праздника меньше пяти дней, оставьте хотя бы сутки на подготовку газеты.",
        ("anniversary", "wedding", "birthday")),
    "/gifts/march-8": Occasion(
        "8 Марта", "Необычный подарок", "на 8 Марта", "book",
        "Подруга перечитывает Гарри Поттера каждую весну? На этот раз она сама окажется в Хогвартсе. Выберите для неё роль ученицы или преподавательницы и один из семи томов.",
        "К восьми утра все школьные лестницы встали на место. Впервые за триста лет. Лида убрала в карман мелок и решила пока никому не рассказывать, как ей это удалось.",
        ("В какую часть любимой истории ей хотелось бы попасть?", "Какой её талант удивил бы даже волшебников?",
         "Какой факультет она выбрала бы сама? Можно доверить выбор автору."),
        "Вложите в букет закладку с именем героини. Предложите угадать, для какой книги она нужна, а затем откройте на телефоне первый разворот.",
        ("mom", "birthday", "february-14")),
    "/gifts/new-year": Occasion(
        "Новый год", "Новогодняя газета", "о вашей семье", "soviet-new-year",
        "Соберите свой год в одном выпуске. Каждому найдётся место — и тому, кто объехал полстраны, и тому, кто всё лето выращивал единственный помидор на балконе.",
        "Главное открытие июля весило 83 грамма. Помидор торжественно разделили на пятерых. В сентябре на семейном совете утвердили покупку второго горшка.",
        ("Какое маленькое событие стало главной новостью года?", "Кто в семье заслуживает премию и как бы она называлась?",
         "Какое общее желание стоит перечитать в следующем декабре?"),
        "Положите под ёлку сложенную газету. Пусть каждый зачитает заметку про соседа. Тем, кто встречает праздник в другом городе, отправьте ссылку, чтобы они листали выпуск вместе с вами.",
        ("birthday", "mom", "anniversary")),
}

# Only the public catalogue and editorial guides belong in search. Never derive URLs from
# request headers, customer links, the order database or the template list.
SEARCH_PAGES = {"/": 0, "/books": 1, "/newspaper": 2}
SEARCH_ALIASES = {"/books/": "/books", "/newspaper/": "/newspaper", "/newspaper-archive.html": "/newspaper"}
SITEMAP = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + "".join(f"  <url><loc>{PUBLIC_STOREFRONT_ORIGIN}{path}</loc></url>\n" for path in (*SEARCH_PAGES, *OCCASIONS))
    + "</urlset>\n"
).encode()
ROBOTS = f"User-agent: *\nDisallow: /api/\n\nSitemap: {PUBLIC_STOREFRONT_ORIGIN}/sitemap.xml\n".encode()
SEARCH_VERIFICATION = (
    b'<meta name="google-site-verification" content="cRo8lFFtC2v6wRhL6MgpvAXVF0_HR7uovtXJIM53axA" />\n'
    b'<meta name="yandex-verification" content="9e4011534aa54ea2" />\n'
)
PRIVATE_PREVIEW_ORIGIN = "https://preview.dopustim-story.ru"
VIEW_CREDENTIAL = "dopustim-view-pass"
ACCESS_COOKIE = "__Host-dopustim_view"
ACCESS_LIFETIME = 12 * 60 * 60
DRAFT_LIFETIME = 30 * 24 * 60 * 60
REQUEST_LIFETIME = 30 * 24 * 60 * 60
REQUEST_PRODUCTS = {"newspaper", "book"}
LOGIN_RATE_WINDOW = 3600
SIGNUP_PER_IP = 10
SIGNUP_TOTAL = 120
SIGNUP_DAY = 900
LOGIN_DAY = 1400
MAIL_DAY = 1800
MAIL_INTERVAL = .26  # Leave headroom under Timeweb Cloud's five messages per second.
MAIL_RETRIES = (60, 300)
NEWSPAPER_PRICE_RUB = 1290
BOOK_PRICE_RUB = 4980
LEGAL_TITLES = {
    "/oferta": "Публичная оферта",
    "/terms": "Пользовательское соглашение сайта",
    "/cookies": "Cookie и данные браузера",
    "/account-consent": "Согласие на сохранение черновика",
    "/privacy": "Политика обработки персональных данных",
    "/consent": "Согласия на обработку данных",
    "/contacts": "Реквизиты и контакты",
}
ADMIN_ENTRY = "/account/workspace"
BOOK_RELATIVES = ("mother", "father", "sister", "brother")
BOOK_LIMITS = {
    "recipient": 4, "surname": 90, "hero": 90, "role": 7, "city": 100, "country": 100,
    "appearance": 600, "character": 1800, "hobbies": 900, "strength": 900, "weakness": 900, "house": 32,
    **{key: 120 for key in BOOK_RELATIVES},
    **{key + "Skip": 3 for key in BOOK_RELATIVES},
}
BOOK_HOUSES = ("Гриффиндор", "Когтевран", "Пуффендуй", "Слизерин", "Пусть выберет автор")
BOOK_VOLUMES = {
    "philosophers-stone": ("Философский камень", "Например, первое письмо из школы магии, неожиданная дружба или тайна старинного камня."),
    "chamber-of-secrets": ("Тайная комната", "Например, тайное послание, загадка школьных подземелий или странный голос за стеной."),
    "prisoner-of-azkaban": ("Узник Азкабана", "Например, встреча под полной луной, тайна прошлого или необычное путешествие во времени."),
    "goblet-of-fire": ("Кубок огня", "Например, неожиданное испытание, соперничество между школами или дружба на турнире."),
    "order-of-the-phoenix": ("Орден Феникса", "Например, тайное общество, урок защиты или смелый поступок ради друзей."),
    "half-blood-prince": ("Принц-полукровка", "Например, пометки в старом учебнике, трудное зелье или загадка из прошлого."),
    "deathly-hallows": ("Дары Смерти", "Например, поиски древних реликвий, путешествие с друзьями или решающий выбор."),
}
BOOK_DEFAULT_VOLUME = next(iter(BOOK_VOLUMES))
BOOK_STATUSES = {"new": "Новый", "in_progress": "В работе", "ready": "Готов", "sent": "Отправлен"}
BOOK_DELIVERABLE_STATUSES = {"ready", "sent"}
BOOK_SOURCE_LIMIT = 5 * 1024 * 1024
BOOK_SOURCE_COUNT = 5
BOOK_PDF_LIMIT = 32 * 1024 * 1024
BOOK_PAGES_LIMIT = 60 * 1024 * 1024
PREVIEW_TEXT_LIMIT = 3 * 1024 * 1024
PREVIEW_MOVIE_LIMIT = 24 * 1024 * 1024
MOVIE_PART = 256 * 1024
MOVIE_COOKIE = "dopustim_preview_movie"
MOVIE_PATH = "/api/book-preview/movie/"
PREVIEW_LIFETIME = 24 * 60 * 60
BOOK_PAGE_COUNT = 400
BOOK_SOURCE_TYPES = {
    "image/jpeg": b"\xff\xd8\xff", "image/png": b"\x89PNG\r\n\x1a\n", "application/pdf": b"%PDF-",
}
BOOK_ORDER_META = """b.id,b.email,b.hero,b.created,COALESCE(f.status,'new') AS status,
                     COALESCE(f.version,0) AS version,COALESCE(f.updated,b.created) AS updated,
                     COALESCE(json_extract(b.answers,'$.volume'),?) AS volume"""
BOOK_ORDER_JOIN = "book_briefs b LEFT JOIN book_fulfillment f ON f.email=b.email AND f.id=b.id"


def book_volume(value):
    return value if isinstance(value, str) and value in BOOK_VOLUMES else BOOK_DEFAULT_VOLUME
DEFAULT_DATA = SITE.parent.parent / "work" / "accounts"
EMAIL = re.compile(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+")
KEY = re.compile(r"[A-Za-z0-9_-]{22}")
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
ORDER_ID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
THEMES = ("christmas", "soviet-new-year", "hogwarts")
LOGIN_AGE = 15 * 60
SESSION_AGE = 30 * 24 * 60 * 60
ORDER_LIMIT = 96 * 1024 * 1024
NEWSPAPER_PAGE_LIMIT = 24  # Leaves room for the personalized closing section.
CUSTOMER_ORDER_LIMIT = 50
CUSTOMER_STORAGE_LIMIT = 512 * 1024 * 1024
FREE_STORAGE_RESERVE = 512 * 1024 * 1024
BOOK_SOURCE_EXTENSIONS = {"image/jpeg": (".jpg", ".jpeg"), "image/png": (".png",),
                          "image/webp": (".webp",), "application/pdf": (".pdf",)}
ADMIN_PAGE_SIZE = 30
VOICE_SAMPLE_RATE = 16000
VOICE_SECONDS = 90
VOICE_LIMIT = 44 + VOICE_SECONDS * VOICE_SAMPLE_RATE * 2

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS legal_documents (
    version TEXT PRIMARY KEY, path TEXT NOT NULL, document BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS legal_events (
    id INTEGER PRIMARY KEY, subject TEXT NOT NULL, action TEXT NOT NULL,
    version TEXT NOT NULL REFERENCES legal_documents(version),
    recorded INTEGER NOT NULL, receipt TEXT
);
CREATE INDEX IF NOT EXISTS legal_subject ON legal_events(subject, id);
CREATE TABLE IF NOT EXISTS order_declarations (
    subject TEXT NOT NULL, product TEXT NOT NULL, order_id TEXT NOT NULL,
    event_id INTEGER NOT NULL REFERENCES legal_events(id),
    PRIMARY KEY(subject, product, order_id)
);
CREATE TABLE IF NOT EXISTS customers (email TEXT PRIMARY KEY, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES customers(email), expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
CREATE TABLE IF NOT EXISTS challenges (
    id TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, link TEXT NOT NULL,
    expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS challenges_expiry ON challenges(expires);
CREATE TABLE IF NOT EXISTS sends (email TEXT NOT NULL, ip TEXT NOT NULL, sent INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sends_expiry ON sends(sent);
CREATE TABLE IF NOT EXISTS public_signup_sends (client TEXT NOT NULL, sent INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS public_signup_sends_expiry ON public_signup_sends(sent);
CREATE TABLE IF NOT EXISTS product_requests (
    email TEXT NOT NULL REFERENCES customers(email) ON DELETE CASCADE,
    product TEXT NOT NULL CHECK (product IN ('newspaper', 'book')),
    created INTEGER NOT NULL,
    PRIMARY KEY (email, product)
);
CREATE INDEX IF NOT EXISTS product_requests_created ON product_requests(created,email,product);
CREATE TABLE IF NOT EXISTS request_removals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, removed INTEGER NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('cancelled', 'expired'))
);
CREATE INDEX IF NOT EXISTS request_removals_date ON request_removals(removed);
CREATE TABLE IF NOT EXISTS voice_usage (
    day INTEGER NOT NULL, client TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(day, client)
);
CREATE TABLE IF NOT EXISTS text_edit_usage (
    day INTEGER NOT NULL, client TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(day, client)
);
CREATE TABLE IF NOT EXISTS orders (
    email TEXT NOT NULL REFERENCES customers(email), id TEXT NOT NULL, title TEXT NOT NULL,
    theme TEXT NOT NULL, created INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (email,id)
);
CREATE TABLE IF NOT EXISTS mail_budget (reserved INTEGER NOT NULL, kind TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mail_budget_time ON mail_budget(reserved);
CREATE TABLE IF NOT EXISTS newspaper_mail_delivery (
    email TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (email,id),
    FOREIGN KEY (email,id) REFERENCES orders(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS result_windows (
    product TEXT NOT NULL CHECK(product IN ('book','newspaper')),
    email TEXT NOT NULL REFERENCES customers(email) ON DELETE CASCADE,
    id TEXT NOT NULL, placed INTEGER NOT NULL, notified INTEGER, expires INTEGER NOT NULL,
    PRIMARY KEY (product,email,id)
);
CREATE INDEX IF NOT EXISTS result_expiry ON result_windows(expires);
CREATE TABLE IF NOT EXISTS newspaper_gifts (
    email TEXT NOT NULL, id TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (email,id), FOREIGN KEY (email,id) REFERENCES orders(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_briefs (
    email TEXT NOT NULL REFERENCES customers(email), id TEXT NOT NULL, hero TEXT NOT NULL,
    created INTEGER NOT NULL, answers TEXT NOT NULL, PRIMARY KEY (email,id)
);
CREATE INDEX IF NOT EXISTS book_briefs_queue ON book_briefs(created DESC,email,id);
CREATE TABLE IF NOT EXISTS book_sources (
    email TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
    name TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
    PRIMARY KEY (email,id,position),
    FOREIGN KEY (email,id) REFERENCES book_briefs(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_fulfillment (
    email TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL,
    version INTEGER NOT NULL, updated INTEGER NOT NULL, gift_url TEXT NOT NULL, pdf BLOB,
    PRIMARY KEY (email,id),
    FOREIGN KEY (email,id) REFERENCES book_briefs(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_gifts (
    email TEXT NOT NULL, id TEXT NOT NULL, access_digest TEXT UNIQUE, page_count INTEGER NOT NULL,
    revision INTEGER NOT NULL, PRIMARY KEY (email,id),
    FOREIGN KEY (email,id) REFERENCES book_fulfillment(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_gift_pages (
    email TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, jpeg BLOB NOT NULL,
    PRIMARY KEY (email,id,position),
    FOREIGN KEY (email,id) REFERENCES book_gifts(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_status_history (
    email TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
    updated INTEGER NOT NULL, PRIMARY KEY (email,id,version),
    FOREIGN KEY (email,id) REFERENCES book_briefs(email,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS book_mail_delivery (
    email TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (email,id),
    FOREIGN KEY (email,id) REFERENCES book_briefs(email,id) ON DELETE CASCADE
);
"""


class RequestError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class MailDeliveryUncertain(Exception):
    pass


def spoken_audio(recording):
    try:
        with wave.open(BytesIO(recording), "rb") as audio:
            frames = audio.getnframes()
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, VOICE_SAMPLE_RATE):
                raise RequestError(400, "voice_format")
            if not VOICE_SAMPLE_RATE // 5 <= frames <= VOICE_SAMPLE_RATE * VOICE_SECONDS:
                raise RequestError(400, "voice_empty")
            pcm = audio.readframes(frames)
            if len(recording) != 44 + frames * 2 or len(pcm) != frames * 2:
                raise RequestError(400, "voice_format")
    except (wave.Error, EOFError):
        raise RequestError(400, "voice_format") from None

    samples = array("h", pcm)
    if sys.byteorder != "little":
        samples.byteswap()
    window_size = VOICE_SAMPLE_RATE // 50
    audible = []
    for start in range(0, frames, window_size):
        window = samples[start:start + window_size]
        mean = sum(window) / len(window)
        signal_power = sum(value * value for value in window) / len(window) - mean * mean
        if signal_power >= 100**2:
            audible.append(start)
    if len(audible) < 4:
        raise RequestError(422, "voice_empty")

    padding = VOICE_SAMPLE_RATE // 4
    start = max(0, audible[0] - padding)
    end = min(frames, audible[-1] + window_size + padding)
    if start == 0 and end == frames:
        return recording
    trimmed = BytesIO()
    with wave.open(trimmed, "wb") as audio:
        audio.setparams((1, 2, VOICE_SAMPLE_RATE, 0, "NONE", "not compressed"))
        audio.writeframes(pcm[start * 2:end * 2])
    return trimmed.getvalue()


def book_hero(answers):
    # Existing paid orders may store the full name in the original hero field.
    return " ".join(filter(None, (answers["hero"], answers.get("surname"))))


def validate_book_brief(body):
    identifier = body.get("id")
    answers = body.get("answers")
    if not isinstance(identifier, str) or not ORDER_ID.fullmatch(identifier) or not isinstance(answers, dict):
        raise RequestError(400, "book_answers")

    if answers.keys() - BOOK_LIMITS.keys() - {"volume", "age"}:
        raise RequestError(400, "book_answers")
    selected = answers.get("volume")
    if not isinstance(selected, str) or selected not in BOOK_VOLUMES:
        raise RequestError(400, "book_answers")
    prepared = {"volume": selected}
    for key, limit in BOOK_LIMITS.items():
        value = answers.get(key, "")
        if not isinstance(value, str):
            raise RequestError(400, "book_answers")
        value = value.strip()
        if len(value) > limit or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", value):
            raise RequestError(400, "book_answers")
        try:
            value.encode("utf-8")
        except UnicodeError:
            raise RequestError(400, "book_answers") from None
        prepared[key] = value

    if prepared["role"] == "teacher":
        age = answers.get("age")
        if not isinstance(age, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", age.strip()):
            raise RequestError(400, "book_answers")
        prepared["age"] = age.strip()
    elif "age" in answers:
        raise RequestError(400, "book_answers")

    if (prepared["recipient"] not in ("self", "gift") or len(prepared["hero"]) < 2
            or prepared["role"] not in ("student", "teacher") or prepared["house"] not in BOOK_HOUSES
            or not all(prepared[key] for key in ("appearance", "city", "country", "character", "hobbies", "strength", "weakness"))):
        raise RequestError(400, "book_answers")
    for key in BOOK_RELATIVES:
        # A checked omission is an explicit choice, never an implicit empty answer.
        if prepared[key + "Skip"] != ("" if prepared[key] else "yes"):
            raise RequestError(400, "book_answers")
    return identifier, prepared


def book_upload(value, limit, error):
    if not isinstance(value, str) or len(value) > 4 * ((limit + 2) // 3):
        raise RequestError(400, error)
    try:
        content = base64.b64decode(value, validate=True)
    except ValueError:
        raise RequestError(400, error) from None
    if not 0 < len(content) <= limit:
        raise RequestError(400, error)
    return content


def book_source_files(files, *, limit=BOOK_SOURCE_LIMIT):
    if not isinstance(files, list) or len(files) > BOOK_SOURCE_COUNT:
        raise RequestError(400, "book_files")
    prepared = []
    for entry in files:
        name = entry.get("name") if isinstance(entry, dict) else None
        if not isinstance(name, str) or not re.fullmatch(r"[^/\\\x00-\x1f\x7f]{1,180}", name):
            raise RequestError(400, "book_files")
        try:
            name.encode("utf-8")
        except UnicodeError:
            raise RequestError(400, "book_files") from None
        content = book_upload(entry.get("content"), limit, "book_files")
        mime = next((kind for kind, signature in BOOK_SOURCE_TYPES.items() if content.startswith(signature)), None)
        if mime is None and content.startswith(b"RIFF") and content[8:12] == b"WEBP":
            mime = "image/webp"
        if mime is None or Path(name).suffix.lower() not in BOOK_SOURCE_EXTENSIONS[mime]:
            raise RequestError(400, "book_files")
        if mime == "image/jpeg" and (len(content) < 6 or not content.endswith(b"\xff\xd9")):
            raise RequestError(400, "book_files")
        if mime == "image/png" and (content[8:16] != b"\x00\x00\x00\x0dIHDR"
                                    or not content.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")):
            raise RequestError(400, "book_files")
        if mime == "image/webp" and (len(content) < 20 or int.from_bytes(content[4:8], "little") + 8 != len(content)
                                     or content[12:16] not in (b"VP8 ", b"VP8L", b"VP8X")):
            raise RequestError(400, "book_files")
        if mime == "application/pdf" and (not re.match(rb"%PDF-[12]\.[0-9][\r\n]", content)
                                           or not content.rstrip().endswith(b"%%EOF")):
            raise RequestError(400, "book_files")
        prepared.append((name, mime, content))
    return prepared


def paper_source(photo, index):
    if not isinstance(photo, dict) or not isinstance(photo.get("question"), str) or len(photo["question"]) > 60:
        raise RequestError(400, "paper_photo")
    if set(photo) == {"question", "jpeg"}:  # Older checkout clients sent only a JPEG preview.
        suffix, content = "jpg", photo["jpeg"]
    elif set(photo) == {"question", "format", "content"} and photo["format"] in ("jpeg","jpg","png","webp"):
        suffix, content = photo["format"], photo["content"]
    else:
        raise RequestError(400, "paper_photo")
    try:
        return book_source_files([dict(name=f"photo-{index+1}.{suffix}", content=content)],
                                 limit=25*1024*1024)[0]
    except RequestError:
        raise RequestError(400, "paper_photo") from None


def scan_book_sources(socket_path, files):
    if not socket_path:
        return
    for _, _, content in files:
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as scanner:
                scanner.settimeout(4)
                scanner.connect(socket_path)
                scanner.sendall(b"zINSTREAM\0")
                scanner.sendall(len(content).to_bytes(4, "big"))
                scanner.sendall(content)
                scanner.sendall(b"\0\0\0\0")
                with scanner.makefile("rb") as stream:
                    result = stream.read(1024)
        except (AttributeError, OSError):
            raise RequestError(503, "file_scan_unavailable") from None
        if result.endswith(b" FOUND\0"):
            raise RequestError(400, "file_unsafe")
        if result != b"stream: OK\0":
            raise RequestError(503, "file_scan_unavailable")


def source_download_name(name, mime):
    extensions = BOOK_SOURCE_EXTENSIONS[mime]
    stem, suffix = os.path.splitext(name)
    return name if suffix.lower() in extensions else stem + extensions[0]


def book_gift_url(value):
    if not isinstance(value, str) or len(value) > 2048 or any(c.isspace() or ord(c) < 32 or c == "\\" for c in value):
        raise RequestError(400, "book_gift_url")
    if value:
        try:
            parts = urlsplit(value)
            valid = parts.scheme == "https" and parts.hostname and not parts.username and not parts.password
            value.encode("utf-8")
        except (ValueError, UnicodeError):
            valid = False
        if not valid:
            raise RequestError(400, "book_gift_url")
    return value


def result_deadline(stamp):
    """Exclusive Moscow midnight after 365 full days following notice."""
    return ((stamp + 10800) // 86400 + 366) * 86400 - 10800


def place_result(db, product, owner, identifier, stamp):
    # A revision never starts another period of access.
    db.execute("""INSERT OR IGNORE INTO result_windows(product,email,id,placed,expires)
                  VALUES (?,?,?,?,?)""", (product, owner, identifier, stamp, result_deadline(stamp)))


def notify_result(db, product, owner, identifier, stamp):
    """Only the first accepted readiness notice may extend the provisional period."""
    deadline = result_deadline(stamp)
    first = db.execute("""UPDATE result_windows SET notified=?,expires=MAX(expires,?)
                          WHERE product=? AND email=? AND id=? AND notified IS NULL""",
                       (stamp, deadline, product, owner, identifier))
    if first.rowcount and product == "newspaper":
        db.execute("""UPDATE newspaper_gifts SET expires=MAX(expires,?) WHERE email=? AND id=?""",
                   (deadline, owner, identifier))


def result_valid(db, product, owner, identifier):
    current = int(time.time())
    if db.execute("""SELECT 1 FROM result_windows WHERE product=? AND email=? AND id=? AND expires<=?""",
                  (product, owner, identifier, current)).fetchone():
        return False
    # Orders from the previous newspaper release already have their own deadline.
    return product != "newspaper" or not db.execute(
        "SELECT 1 FROM newspaper_gifts WHERE email=? AND id=? AND expires<=?",
        (owner, identifier, current)).fetchone()


def customer_result_filter(db, product):
    """Keep legacy results visible, even with payments offline. Admin records are independent."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sales'").fetchone():
        return ""
    alias = {"book": "b", "newspaper": "o"}[product]
    return f"""AND NOT EXISTS (SELECT 1 FROM sales s
               WHERE s.id={alias}.id AND s.email={alias}.email AND s.product='{product}'
                 AND (s.refund_started IS NOT NULL OR s.refunded IS NOT NULL
                      OR s.state IN ('refund_pending','refunded')))"""


def book_order_record(db, email, identifier, *, customer=False):
    visible = customer_result_filter(db, "book") if customer else ""
    row = db.execute(f"""SELECT {BOOK_ORDER_META},b.answers,COALESCE(f.gift_url,'') AS gift_url,
                                f.pdf IS NOT NULL AS has_pdf
                         FROM {BOOK_ORDER_JOIN} WHERE b.email=? AND b.id=? {visible}""",
                     (BOOK_DEFAULT_VOLUME, email, identifier)).fetchone()
    if row is None or not result_valid(db, "book", email, identifier):
        return None
    record = dict(row)
    record["answers"] = json.loads(record["answers"])
    record["answers"].setdefault("volume", BOOK_DEFAULT_VOLUME)
    return record


def extract_template(page, template_id):
    before, marker, tail = page.partition(b'<template id="' + template_id + b'">')
    template, end, after = tail.partition(b"</template>")
    if not marker or not end:
        raise RuntimeError("Missing site template: " + template_id.decode())
    return template, before + after


def full_page(template, body_marker):
    head, marker, body = template.partition(body_marker)
    if not marker:
        raise RuntimeError("The site template has no body")
    return b'<!doctype html><html lang="ru"><head>' + head + b"</head><body>" + body + b"</body></html>"


# Names are inferred from the book's own visible text only. Never use an account,
# a file name or an order. A doubtful match may be left blank in the editor.
LETTER_NAMES_F = frozenset("""
Аврора Агата Агния Аделина Азалия Аида Александра Алёна Алина Алиса Алла Альбина Амелия Амина Анастасия
Ангелина Анна Антонина Анфиса Арина Ариана Ася Аня Алия Богдана Валентина Валерия Варвара
Варя Василиса Вера Вероника Виктория Вика Виолетта Влада Галина Геля Дарья Даша Диана Дина Ева Евгения
Евдокия Екатерина Елена Елизавета Есения Жанна Злата Зоя Ирина Инна Ира Камилла Камила Карина Катерина
Катя Кира Кристина Ксения Ксюша Лариса Лера Лиза Лидия Лилия Лина Любовь Людмила Люба Маша Майя
Маргарита Марина Мария Марьяна Марта Мила Милана Мирослава Надежда Надя Настя Наталья Наталия Наташа
Нелли Ника Нина Оксана Олеся Оля Ольга Полина Поля Регина Света Светлана Софья София Соня Снежана Стелла
Таисия Тамара Таня Татьяна Ульяна Элина Эльвира Эмилия Юлия Юля Яна Ярослава Ясмина
""".split())
LETTER_NAMES_M = frozenset("""
Адам Александр Алексей Алёша Альберт Андрей Антон Аркадий Арсен Арсений Артём Артур Богдан Борис Вадим
Валентин Валерий Ваня Василий Виктор Виталий Владимир Владислав Влад Всеволод Вячеслав Геннадий Георгий
Герман Глеб Григорий Гриша Даниил Данила Данил Даня Денис Дима Дмитрий Евгений Егор Захар Иван Игорь
Илья Илюша Кирилл Коля Константин Костя Лев Леонид Лёша Максим Макар Марк Матвей Михаил Миша Мирон
Никита Николай Олег Павел Паша Пётр Роман Рома Руслан Савелий Семён Сергей Степан Тимофей Тимур
Фёдор Федя Ярослав Ян Яков
""".split())
LETTER_NAME = r"[А-ЯЁA-Z][а-яёa-z]+(?:[-’'][А-ЯЁA-Z][а-яёa-z]+)?"
LETTER_SURNAME = re.compile(r"(?:ов|ев|ёв|ин|ын|овский|евский|ский|цкий|ова|ева|ёва|ина|ына|ская|цкая|енко|ян|идзе|швили|чук|ич)$")
LETTER_PEOPLE = {n.replace("ё", "е"): n for n in LETTER_NAMES_F | LETTER_NAMES_M | {"Саша","Женя","Валя","Слава"}}
LETTER_NO_NAME = frozenset("""
Госпожа Господин Мистер Мисс Подруга Друг Читатель Читательница Ученик Ученица Волшебник Волшебница
Мама Папа Хогвартс Директор Школа Глава Профессор Отправитель Часть Книга Письмо Доброе Здравствуйте
Дорогая Дорогой Уважаемая Уважаемый Эта Первое Первая Англия Ваша Ваш Поттер Гарри Гермиона Рон Дамблдор
Макгонагалл Минерва Альбус Роулинг Джоан Шляпа Философский
""".split())


def letter_recipient(texts):
    """Prefer a school salutation and its matching full name over simple frequency."""
    excerpt = "\n".join(t[:5400] for t in texts if t and t.strip())[:72000]
    excerpt = re.sub(r"[^\S\n]+", " ", excerpt.replace("\u00ad", ""))
    if not excerpt.strip():
        return ""
    # Covers and printed salutations frequently use small caps or all caps.
    excerpt = re.sub(r"(?<!\w)[А-ЯЁA-Z]{2,}(?!\w)", lambda m: m[0].title(), excerpt)
    # Capture an explicit recipient or a title even when it is printed in capitals.
    line = re.compile(r"(?im)^\s*(?:имя(?: героя| получателя)?|героиня|герой|получатель|адресат)"
                      r"[ \t]*[—–:\-][ \t]*([а-яёa-z’' -]{2,64})[.!]?[ \t]*$")
    who = line.search(excerpt)
    if who:
        name = who[1].strip().title()
        if re.fullmatch(LETTER_NAME + "(?: " + LETTER_NAME + "){0,2}", name):
            return name
    # In a school letter the salutation may give only the surname. Recover the
    # first name from the title or story, without guessing from a declined surname.
    names = re.findall(r"(?<!\w)("+LETTER_NAME+r")(?!\w)", excerpt)
    frequencies = {}
    for name in names:
        frequencies[name] = frequencies.get(name, 0) + 1
    pairs = re.findall(r"(?=(" + LETTER_NAME + r") (" + LETTER_NAME + r")(?!\w))", excerpt)
    def pair_for(name, surname=False):
        for first, last in pairs:
            if first in LETTER_NO_NAME or last in LETTER_NO_NAME or first == last:
                continue
            if (surname and last == name and (first.replace("ё","е") in LETTER_PEOPLE or frequencies.get(first,0)>1)
                    or not surname and first == name and LETTER_SURNAME.search(last)
                    and last.replace("ё","е") not in LETTER_PEOPLE):
                return first + " " + last
        return name

    salutation = re.compile(r"(?i:\b(уважаем(?:ая|ый)|дорог(?:ая|ой)|здравствуй(?:те)?|приветствуем))[,! ]+\s*"
                            r"(?:(?i:(госпожа|господин|мистер|мисс|миссис))\s+)?"
                            r"("+LETTER_NAME+r")(?: ("+LETTER_NAME+r"))?[ \t]*[!,.\n]")
    greetings = list(salutation.finditer(excerpt + "\n"))
    addressed = ""
    for m in sorted(greetings, key=lambda x: (
            "хогвартс" not in excerpt[max(0,x.start()-440):x.end()+350].casefold(),
            not x[1].lower().startswith("уважа"), x.start())):
        name, last = m[3], m[4]
        if name in LETTER_NO_NAME or last in LETTER_NO_NAME:
            continue
        if last:
            return name + " " + last
        if m[2] and LETTER_SURNAME.search(name):
            found = pair_for(name, True)
            if found != name:
                return found
            addressed = addressed or (m[2].lower() + " " + name)
            continue
        if not m[2] or name.replace("ё","е") in LETTER_PEOPLE:
            return pair_for(name)

    if addressed:
        return addressed

    title = re.search(r"(?im)^[ \t]*([а-яёa-z’'-]+(?: [а-яёa-z’'-]+)?)\s+и\s+(?:философский камень|тайная комната|"
                      r"узник азкабана|кубок огня|орден феникса|принц-полукровка|дары смерти)\b", excerpt)
    if title:
        name = title[1].title()
        if not any(t in LETTER_NO_NAME for t in name.split()):
            return pair_for(name)

    # A dedication by itself often uses the dative case.
    for dedication in re.finditer(r"(?im)^[ \t]*(?:(для|посвящается|эта книга принадлежит|книга для|посвящается любимой)"
                                  r" +)([а-яё-]{2,32})[!., \n]", excerpt[:2400] + "\n"):
        target = dedication[2].title().replace("ё","е")
        genitive = dedication[1].lower().endswith("для")
        choices = set()
        for candidate in LETTER_PEOPLE:
            if candidate.endswith(("ия","ья")):
                endings = {candidate[:-1]+"и" if genitive or candidate.endswith("ия") else candidate[:-1]+"е"}
            elif candidate.endswith(("а","я")):
                ending = ("и" if candidate[-2] in "гкхжчшщ" or candidate.endswith("я") else "ы") if genitive else "е"
                endings = {candidate[:-1]+ending}
            elif candidate.endswith(("й","ь")):
                endings = {candidate[:-1]+("я" if genitive else "ю")}
            else:
                endings = {candidate+("а" if genitive else "у")}
            if target in endings:
                choices.add(candidate)
        if len(choices)==1:
            return pair_for(choices.pop())

    for first, last in pairs:
        if (first.replace("ё","е") in LETTER_PEOPLE and last not in LETTER_NO_NAME
                and LETTER_SURNAME.search(last) and last.replace("ё","е") not in LETTER_PEOPLE
                and frequencies.get(first,0) >= 2):
            return first + " " + last
    ranked = sorted(((n, freq) for n, freq in frequencies.items()
                     if n.replace("ё","е") in LETTER_PEOPLE and n not in LETTER_NO_NAME),
                    key=lambda p: -p[1])
    if not ranked:
        return ""
    name, count = ranked[0]
    if len(ranked)>1 and count <= ranked[1][1]:
        return ""
    # One isolated name amidst other prose can be a passing reference.
    if count==1 and not (re.search(r"(?m)^\s*"+re.escape(name)+r"\s*$", excerpt[:450]) or pair_for(name)!=name):
        return ""
    return pair_for(name)


def letter_greeting(name):
    if not name:
        return "Здравствуйте!"
    first = name.split()[0].split("-")[0].title()
    known = LETTER_PEOPLE.get(first.replace("ё","е"))
    if known in LETTER_NAMES_F or first in ("Госпожа", "Мисс", "Миссис"):
        return f"Уважаемая {name}!"
    if known in LETTER_NAMES_M or first in ("Господин", "Мистер"):
        return f"Уважаемый {name}!"
    return f"Здравствуйте, {name}!"


def validate_preview_movie(raw):
    """Bounded ISO base media boxes. Accept an MP4 video track with AVC and optional AAC."""
    def boxes(start, end):
        count = 0
        while start < end:
            count += 1
            if count > 4096 or end - start < 8:
                raise RequestError(400, "preview_movie")
            size = int.from_bytes(raw[start:start+4], "big")
            kind = raw[start+4:start+8]
            header = 8
            if size == 1:
                size = int.from_bytes(raw[start+8:start+16], "big")
                header = 16
            elif size == 0:
                size = end - start
            if size < header or start + size > end:
                raise RequestError(400, "preview_movie")
            yield kind, start + header, start + size
            start += size

    if raw[4:8] != b"ftyp" or len(raw) < 128:
        raise RequestError(400, "preview_movie")
    data = video = False
    for kind, a, b in boxes(0, len(raw)):
        if kind == b"mdat" and b > a:
            data = True
        if kind != b"moov":
            continue
        for atom, left, right in boxes(a, b):
            if atom != b"trak":
                continue
            for key, i, j in boxes(left, right):
                if key != b"mdia":
                    continue
                track, codec = None, None
                for field, p, q in boxes(i, j):
                    if field == b"hdlr" and q-p >= 12:
                        track = raw[p+8:p+12]
                    if field == b"minf":
                        for sub, u, v in boxes(p, q):
                            if sub == b"stbl":
                                for name, x, y in boxes(u,v):
                                    if name == b"stsd" and y-x>=16:
                                        codec = raw[x+12:x+16]
                if track == b"vide":
                    if codec not in (b"avc1", b"avc3"):
                        raise RequestError(400, "preview_codec")
                    video = True
                if track == b"soun" and codec != b"mp4a":
                    raise RequestError(400, "preview_codec")
    if not data or not video:
        raise RequestError(400, "preview_movie")


def movie_range(header, length):
    """Return a single byte interval, including open-ended and suffix requests."""
    if header is None:
        return 0, length-1
    match = re.fullmatch(r"bytes=([0-9]{0,12})-([0-9]{0,12})", header.strip())
    if not match or not any(match.groups()):
        return None
    if not match[1]:
        count = min(int(match[2]), length)
        return (length-count, length-1) if count else None
    start = int(match[1])
    end = min(int(match[2]), length-1) if match[2] else length-1
    return (start, end) if start <= end else None


def preview_letter(db):
    # Older, still-valid tests have no letter table. Read their text without
    # changing the link, the book, or its original expiry.
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='letter'").fetchone():
        row = db.execute("SELECT * FROM letter WHERE slot=1").fetchone()
        if row:
            return dict(row)
    texts = (row[0] for row in db.execute(
        "SELECT substr(prose,1,5400) FROM page WHERE prose IS NOT NULL ORDER BY position LIMIT 14"))
    recipient = letter_recipient(texts)
    if len(recipient) > 80:
        recipient = ""
    return dict(slot=1, recipient=recipient, suggested=recipient, version=0, movie="", size=0)


def save_preview_letter(db, info, recipient, film):
    # Only a successfully validated edit replaces the old letter and video.
    movie, size = info["movie"], info["size"]
    if film is not None:
        db.execute("DELETE FROM movie_parts")
        movie = secrets.token_urlsafe(16) if film else ""
        size = len(film)
        db.executemany("INSERT INTO movie_parts(position,content) VALUES (?,?)",
                       ((i//MOVIE_PART, memoryview(film)[i:i+MOVIE_PART]) for i in range(0,size,MOVIE_PART)))
    db.execute("""INSERT INTO letter(slot,recipient,suggested,version,movie,size) VALUES(1,?,?,?,?,?)
                  ON CONFLICT(slot) DO UPDATE SET recipient=excluded.recipient,version=excluded.version,
                      movie=excluded.movie,size=excluded.size""",
               (recipient, info["suggested"], info["version"]+1, movie, size))
    return preview_letter(db)


def chapter_heading(prose):
    """Short headings from the printed page only. Never expose PDF metadata."""
    for line in prose.splitlines()[:4]:
        line = line.strip()
        if 1 <= len(line) <= 115 and re.match(
            r"^(?:(?:глава|часть|книга|раздел)\s+\w+|пролог|эпилог|послесловие|предисловие|введение|оглавление)\b",
            line, re.I,
        ) and not re.search(r"\.{3,}|…+\s*\d+$", line):
            return line
    return ""


def preview_matches(db, query):
    """Stream through the bounded text layer, returning just one short excerpt per page."""
    def fold(s):
        return " ".join(s.lower().replace("ё", "е").split())
    term = fold(query)
    if not 2 <= len(term) <= 80:
        raise RequestError(400, "book_search")
    results = []
    for pos, prose in db.execute("SELECT position,prose FROM page WHERE prose IS NOT NULL ORDER BY position"):
        text = " ".join(prose.split())
        at = fold(text).find(term)
        if at != -1:
            left, right = max(0, at-45), at + len(term) + 60
            results.append([pos, ("…" if left else "") + text[left:right] + ("…" if right < len(text) else "")])
    return results


@cache
def library_covers():
    # Keep one source of artwork: the volume buttons of the existing storefront.
    shelf, _ = extract_template(SITE.read_bytes(), b"bookshelf-template")
    covers = {}
    for key, inner in re.findall(rb'<button[^>]+class="volume"[^>]+data-key="([a-z-]+)"[^>]*>(.*?)</button>', shelf, re.S):
        image = re.search(rb'<img[^>]+class="cover-image"[^>]+src="(/assets/storefront/[a-f0-9]{64}\.webp)"', inner)
        if image:
            covers[key.decode()] = image[1].decode()
    return covers


SITE_ICON = "/assets/storefront/76c837191b3f443dce5420ce4a5e783eeecf1ed4ffb3a041b920e8a81535b5ef.png"
BRAND_IMAGE = "/assets/storefront/be92902f1b1ee6ec67072531466a287d8a1fd88b053ad2db0af9b723ab872765.webp"
COVERS = {
    "book": ("/assets/storefront/aa4f56ac88a603410bedd1707323181953d4a82578df82cfb4be01f383516996.webp",
             "Бордовая обложка книги «Письмо из Хогвартса» с золотым тиснением", 780, 1170),
    "soviet-new-year": ("/assets/storefront/f6550f64cd0df2143f8824e67b324945cdd75ab176d5a91fea5a90b91b2f194c.webp",
                        "Первая полоса газеты «Советский Новый год» с семейной фотографией", 1191, 1684),
    "christmas": ("/assets/storefront/48b37da5b7545f253a87c7d10cb40214a1572c6f7e68d1fb407167ff5d453850.webp",
                  "Пример первой полосы персональной газеты в рождественском оформлении", 1191, 1684),
}
CATALOG_METADATA = {
    "/": ("Персональные подарки на заказ — газета с фото и книга | Допустим",
          "Выберите подарок близкому человеку. Редактор соберёт газету из ваших историй и фотографий или напишет книгу с вашим героем. Полистайте примеры до заказа.",
          "soviet-new-year"),
    "/newspaper": ("Персональная газета в подарок с фото на заказ | Допустим",
                   "Газета на день рождения, юбилей или свадьбу с вашими фотографиями, историями и кроссвордом. Три зимних оформления, PDF для печати и ссылка для чтения.",
                   "soviet-new-year"),
    "/books": ("Персональная книга на заказ, где вы главный герой | Допустим",
               "Книга в подарок поклоннику Гарри Поттера. Выберите том и роль, опишите характер и внешность героя. Прочитайте отрывок и посмотрите, как выглядит разворот.",
               "book"),
}


@cache
def search_head(path, checkout_open):
    origin = PUBLIC_STOREFRONT_ORIGIN
    url = origin + path
    company = {"@type": "Organization", "@id": origin + "/#publisher", "name": "Допустим,",
               "url": origin + "/", "logo": origin + BRAND_IMAGE}
    guide = OCCASIONS.get(path)
    if guide:
        heading = guide.heading + " " + guide.accent
        title, description, edition = heading + " | Допустим", guide.intro, guide.edition
        nodes = [
            {"@type": "Article", "mainEntityOfPage": url, "headline": heading, "description": description,
             "author": company, "inLanguage": "ru-RU", "image": origin + COVERS[edition][0]},
            {"@type": "BreadcrumbList", "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": "Допустим,", "item": origin + "/"},
                {"@type": "ListItem", "position": 2, "name": guide.label, "item": url}]},
        ]
    else:
        title, description, edition = CATALOG_METADATA[path]
        if path == "/":
            nodes = [company, {"@type": "WebSite", "url": url, "name": "Допустим,",
                               "alternateName": "Допустим", "publisher": {"@id": company["@id"]}}]
        else:
            book = path == "/books"
            nodes = [{"@type": "Service", "name": "Персональная книга" if book else "Персональная газета",
                      "description": description, "provider": company, "url": url, "areaServed": "RU",
                      "image": origin + COVERS[edition][0],
                      "offers": {"@type": "Offer", "url": url, "priceCurrency": "RUB",
                                 "price": BOOK_PRICE_RUB if book else NEWSPAPER_PRICE_RUB,
                                 "availability": "https://schema.org/" + ("InStock" if checkout_open else "OutOfStock")}}]
    cover, alt, width, height = COVERS[edition]
    og = {"type": "article" if guide else "website", "site_name": "Допустим,", "locale": "ru_RU",
          "title": title, "description": description, "url": url, "image": origin + cover,
          "image:alt": alt, "image:width": str(width), "image:height": str(height)}
    data = json.dumps({"@context": "https://schema.org", "@graph": nodes},
                      ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    return (f'<title>{escape(title)}</title>\n<meta name="description" content="{escape(description)}">\n'
            + "".join(f'<meta property="og:{k}" content="{escape(v)}">\n' for k, v in og.items())
            + f'<script type="application/ld+json">{data}</script>\n').encode()


def occasion_links(related=None):
    paths = OCCASIONS if not related else ["/gifts/" + key for key in related]
    label = "Другие поводы" if related else "Идеи подарков"
    links = "".join(f'<a href="{path}">{escape(OCCASIONS[path].label)}<span aria-hidden="true">↗</span></a>'
                    for path in paths)
    return (f'<nav class="occasion-index wrap" aria-labelledby="gift-ideas"><h2 id="gift-ideas">{label}</h2>'
            f'<div>{links}</div></nav>')


INDEX_STYLE = """
.occasion-index{max-width:1120px;padding-block:clamp(28px,4vw,54px);border-top:1px solid var(--line);color:var(--print)}
.occasion-index h2{margin:0 0 14px;font:600 clamp(21px,2vw,26px)/1.2 var(--display);letter-spacing:-.04em}
.occasion-index div{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:0 clamp(16px,4vw,64px)}
.occasion-index a{display:flex;align-items:center;justify-content:space-between;gap:6px;min-height:48px;
font:500 clamp(15px,1.3vw,17px)/1.4 var(--sans);padding:10px 0;text-decoration:none;color:inherit}
.occasion-index span{color:var(--red);font:20px/1 var(--sans)}
.occasion-index a:is(:hover,:focus-visible){color:var(--red);text-decoration:underline;text-underline-offset:5px}
@media(max-width:760px){.occasion-index div{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:480px){.occasion-index a{font-size:14px}.occasion-index span{font-size:16px}}
"""


GUIDE_STYLE = """
:root{--print:#30241f;--red:#ac2b19;--line:#55290d26;--muted:#66544b;
--title:'Cormorant Infant',Georgia,serif;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
--display:Onest,var(--sans)}
*{box-sizing:border-box}
body,h1,h2,p,blockquote,ul{margin:0}
body{background:radial-gradient(ellipse 52% 570px at 81% 375px,#f6d2a7b3,transparent),#fbf8f3;
color:var(--print);font:400 17px/1.53 var(--sans);-webkit-font-smoothing:antialiased}
.wrap{width:min(90%,1120px);margin-inline:auto}
a{color:var(--red);text-underline-offset:4px;text-decoration-thickness:1px}
a:focus-visible{outline:3px solid var(--red);outline-offset:5px}
a:hover{color:#72150e}
header,footer,.guide-hero,.edition-preview,.choose-edition,.suggestion{display:flex;align-items:center}
header,footer,.suggestion{justify-content:space-between;gap:18px}
header{padding-block:22px;border-bottom:1px solid var(--line)}
header a{display:flex;align-items:center;min-height:44px;font:500 15px var(--display);color:inherit;text-decoration:none}
header img{width:clamp(136px,16vw,184px);height:auto;filter:brightness(.205) sepia(1) saturate(4) hue-rotate(308deg)}
.guide-hero{display:grid;grid-template-columns:55% 45%;padding:clamp(34px,5vw,70px) 0}
.guide-hero h1{font:600 clamp(46px,5.25vw,78px)/.99 var(--title);letter-spacing:-.04em;
text-wrap:balance;overflow-wrap:break-word}
.guide-hero em{display:block;color:var(--red);font-weight:inherit}
.lead{max-width:52ch;margin:22px 0;line-height:1.55;font-size:clamp(17px,1.45vw,20px);color:var(--muted)}
.price-line{font:600 clamp(17px,1.7vw,21px)/1.4 var(--display);letter-spacing:-.02em}
.choose-edition{background:var(--red);border-radius:40px;padding:15px 26px;gap:24px;
font:600 16px/1.35 var(--display);color:white;width:fit-content;margin-top:18px;text-decoration:none}
.choose-edition:hover{background:#902010;color:white}
.edition-preview{grid-column:2;grid-row:1/3;position:relative;flex-direction:column;justify-content:center;
justify-self:center;width:100%;isolation:isolate;text-decoration:none;padding-top:12px}
.edition-preview img{width:auto;height:clamp(282px,30vw,388px);max-width:82%;object-fit:contain;transform:rotate(6deg);
filter:drop-shadow(-5px 16px 13px #68301840)}
.edition-preview svg{position:absolute;width:100%;height:auto;top:15%;z-index:-1;overflow:visible}
.edition-preview span{margin-top:37px;font:500 15px/1.5 var(--display);text-decoration:underline}
@media(prefers-reduced-motion:no-preference){
 .edition-preview img,.choose-edition{transition:transform .28s ease,background-color .2s ease}
 .edition-preview:hover img{transform:rotate(3deg) translateY(-4px)}
 .choose-edition:active{transform:scale(.97)}
}
.guide-copy{align-self:end}
.guide-action{align-self:start}
.story{display:grid;grid-template-columns:1fr 1fr;gap:7%;border-block:1px solid var(--line);padding-block:44px}
.story h2,.handoff h2{font:600 clamp(24px,2.4vw,32px)/1.16 var(--display);letter-spacing:-.045em;margin-bottom:16px}
blockquote{font:600 clamp(25px,2.3vw,33px)/1.15 var(--title);letter-spacing:-.012em}
.story ul{padding:0 0 0 1.1em}
.story li+li{margin-top:10px}
.story li::marker{color:var(--red)}
.handoff{max-width:750px;margin:auto;padding-block:clamp(36px,5vw,70px)}
.handoff p+p{margin-top:14px;color:var(--muted)}
.suggestion{flex-wrap:wrap;margin-top:22px;gap:8px 26px;justify-content:flex-start}
.suggestion a,footer a{display:inline-flex;align-items:center;min-height:44px;font-weight:500}
.occasion-index div{grid-template-columns:repeat(3,minmax(0,1fr))}
footer{border-top:1px solid var(--line);flex-wrap:wrap;justify-content:center;gap:0 34px;
padding-block:20px 34px;font-size:15px}
footer a{color:var(--muted)}
@media(max-width:760px){
 body{font-size:16px;background:radial-gradient(ellipse 320px 260px at 55% 390px,#f7d8b8ba,transparent),#fbf8f3}
 header{padding-block:10px}
 .guide-hero{display:flex;flex-direction:column;text-align:center;padding:32px 0 38px}
 .guide-copy,.guide-action{align-self:center}
 .guide-hero h1{font-size:clamp(36px,8.65vw,52px)}
 .lead{font-size:16px;line-height:1.44;margin:16px auto 6px}
 .edition-preview{max-width:345px;padding:20px 0}
 .edition-preview img{height:clamp(180px,46vw,230px)}
 .edition-preview svg{width:82%;top:12%}
 .edition-preview span{margin-top:24px;display:inline-flex;min-height:36px;align-items:center}
 .choose-edition{margin:14px auto 0}
 .story{grid-template-columns:1fr;gap:30px;padding:32px 0}
 .occasion-index div{grid-template-columns:1fr}
}
@media(max-width:480px){header a{font-size:14px}.guide-hero h1{font-size:clamp(33px,9vw,43px)}
 .edition-preview{padding-bottom:12px}.lead{text-wrap:pretty}footer{gap:0 20px}}
"""


@cache
def occasion_template(path, checkout_open):
    guide = OCCASIONS[path]
    book = guide.edition == "book"
    cover, alt, width, height = COVERS[guide.edition]
    sample = "/books#fragment" if book else "/newspaper#/issue/" + guide.edition
    preview = "Читать отрывок" if book else "Листать пример газеты"
    destination = "/books" if book else "/newspaper"
    price = format_ruble_price(BOOK_PRICE_RUB if book else NEWSPAPER_PRICE_RUB).decode()
    if book:
        choice = "Выбрать книгу"
        duration = "до 5 календарных дней"
        heading = "Что рассказать автору"
        example = "Идея для главы"
        details = ("Выберите том и роль героя в Хогвартсе. В анкете опишите его внешность и характер. "
                   "Фотографию для иллюстраций можно добавить по желанию.")
        timing = "На книгу уйдёт до пяти календарных дней со следующего дня после оплаты и получения анкеты с материалами."
        alternative = '<a href="/newspaper">Посмотреть газеты</a>'
    else:
        choice = "Выбрать газету"
        duration = "в течение 24 часов"
        heading = "Что спросить у близких"
        example = "Идея для заметки"
        selection = {"/gifts/birthday": "«День рождения»", "/gifts/new-year": "«Новый год»"}.get(path)
        prompt = f"выберите {selection}" if selection else "выберите «Свой повод» и напишите название праздника"
        details = (f"В анкете {prompt}. Редактор создаст новый выпуск по вашим рассказам и фотографиям. "
                   "Сейчас на выбор три зимних оформления. Посмотрите образец перед заказом.")
        timing = "Газета будет готова в течение 24 часов после оплаты и получения анкеты с материалами."
        alternative = '<a href="/books">Посмотреть книги</a>'
    if not checkout_open:
        choice = "Посмотреть книги" if book else "Посмотреть газеты"
        duration = "приём заказов приостановлен"
    prompts = "".join(f"<li>{escape(text)}</li>" for text in guide.prompts)
    # Share local fonts with the storefront, without embedding its scripts or hidden form states.
    head = site_templates()[0].split(b"</head>", 1)[0].decode()
    fonts = "".join(face for face in re.findall(r"@font-face\s*{[^}]*}", head)
                    if "Cormorant Infant" in face or "Onest" in face)
    return f"""<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#fbf8f3"><link rel="icon" href="{SITE_ICON}">
<style>{fonts}{INDEX_STYLE}{GUIDE_STYLE}</style></head><body>
<header class="wrap"><a href="/" aria-label="Допустим, на главную"><img src="{BRAND_IMAGE}" width="400" height="82" alt=""></a>
<a href="/#gifts">Все подарки</a></header>
<main class="occasion wrap"><article>
<div class="guide-hero"><div class="guide-copy">
<h1>{escape(guide.heading)} <em>{escape(guide.accent)}</em></h1><p class="lead">{escape(guide.intro)}</p></div>
<a class="edition-preview" href="{sample}">
<svg viewBox="0 0 480 300" fill="none" aria-hidden="true">
<defs><linearGradient id="silk" x1="0" x2="1" y1="0" y2="0">
<stop stop-color="#e36748"/><stop offset=".18" stop-color="#9f2612"/><stop offset=".55" stop-color="#ec7a59"/>
<stop offset=".86" stop-color="#962916"/><stop offset="1" stop-color="#e17b5b"/></linearGradient></defs>
<path d="M5 216C95 217 98 68 45 93C-13 121 150 248 270 146S471 27 449 97C424 181 354 121 475 82"
 stroke="url(#silk)" stroke-width="8" stroke-linecap="round"/>
<path d="M73 15q1 23 14 24-13 1-14 24-1-23-14-24 13-1 14-24m327 193q1 22 13 23-12 1-13 23-1-22-13-23 12-1 13-23" fill="#b07c46"/>
</svg>
<img src="{cover}" alt="{escape(alt)}" width="{width}" height="{height}" fetchpriority="high">
<span>{preview}</span></a>
<div class="guide-action"><p class="price-line">{price} · {duration}</p>
<a class="choose-edition" href="{destination}">{choice}<span aria-hidden="true">→</span></a></div></div>
<section class="story"><div><h2>{example}</h2><blockquote>{escape(guide.excerpt)}</blockquote></div>
<div><h2>{heading}</h2><ul>{prompts}</ul></div></section>
<section class="handoff"><h2>Как вручить подарок</h2><p>{escape(guide.delivery)}</p>
<p>{details}</p><p>{timing} Вы получите PDF и ссылку для чтения с перелистыванием. Печать и доставка в стоимость не входят.</p>
<div class="suggestion"><a href="{destination}">{choice}</a>{alternative}</div></section>
</article></main>
{occasion_links(guide.related)}
<footer class="wrap"><a href="/contacts">Контакты</a><a href="/oferta">Условия заказа</a>
<a href="/privacy">Персональные данные</a><a href="/account">Личный кабинет</a></footer>
</body></html>""".encode()


def format_ruble_price(amount):
    return (f"{amount:,}".replace(",", "\u202f") + "\u00a0₽").encode()


@cache
def strip_postcard_demo(markup):
    return re.sub(rb"<!-- postcard-demo:start -->.*?<!-- postcard-demo:end -->", b"", markup, flags=re.S)


@cache
def site_templates(selling=False, *, creative=False):
    if creative and selling:
        raise ValueError("The private test cannot accept sales")
    source = SITE.read_bytes()
    # Select disclosures before extracting any page, including the book questionnaire.
    # This flag comes from the configured server, never from a browser parameter.
    source = re.sub(rb"<!--if-creative-->(.*?)<!--else-creative-->(.*?)<!--end-creative-->",
                    lambda match: match[1 if creative else 2], source, flags=re.S)
    if any(tag in source for tag in (b"<!--if-creative", b"<!--else-creative", b"<!--end-creative")):
        raise RuntimeError("Invalid preview variant")
    # Fail before listening if an older release installer omitted the storefront files.
    for name in {match[1].decode() for match in STOREFRONT_REFERENCE.finditer(source)}:
        asset = STOREFRONT_ASSETS / name
        if asset.is_symlink() or not asset.is_file():
            raise RuntimeError(f"Missing storefront release file: {name}")
    motion, page = extract_template(source, b"storefront-motion")
    page = page.replace(b"<!-- storefront-motion -->", motion)
    palette, page = extract_template(page, b"storefront-palette")
    page = page.replace(b"<!-- storefront-palette -->", palette)
    glass, page = extract_template(page, b"storefront-liquid-cta")
    page = page.replace(b"<!-- storefront-liquid-cta -->", glass)
    # Both the catalogue and its previews use the original pages and book excerpt.
    for sample in (b"sample-pages", b"sample-spread"):
        content, page = extract_template(page, sample)
        page = page.replace(b"<!-- " + sample + b" -->", content)
    picker, page = extract_template(page, b"gift-picker-template")
    shelf, page = extract_template(page, b"bookshelf-template")
    draft_tools, page = extract_template(page, b"draft-tools")
    page = page.replace(b"<!-- draft-tools -->", draft_tools)
    customer, page = extract_template(page, b"customer-account-template")
    marker = b"<!-- customer-account-body -->"
    customer = customer.replace(marker, marker + draft_tools)
    _, page = extract_template(page, b"gift-reader-template")
    _, page = extract_template(page, b"book-reader-template")
    _, page = extract_template(page, b"book-preview-template")
    admin, page = extract_template(page, b"private-admin-template")
    admin_login, page = extract_template(page, b"admin-login-template")
    passkey_client, page = extract_template(page, b"admin-passkey-client")
    legal_layout, page = extract_template(page, b"legal-layout")
    newspaper_price = format_ruble_price(NEWSPAPER_PRICE_RUB)
    book_price = format_ruble_price(BOOK_PRICE_RUB)
    newspaper_price_marker = b"<!-- newspaper-price -->"
    book_price_marker = b"<!-- book-price -->"
    picker = picker.replace(newspaper_price_marker, newspaper_price).replace(book_price_marker, book_price)
    logo = re.search(rb'<header class="brand-bar wrap">\s*(?:<a\b[^>]*>\s*)?<img src="([^"]+)"', picker)
    if not logo:
        raise RuntimeError("Missing customer account logo")
    legal_pages = {}
    for path, title in LEGAL_TITLES.items():
        document, page = extract_template(page, b"legal-" + path[1:].encode())
        document = re.sub(rb"<!--if-sales-->(.*?)<!--else-sales-->(.*?)<!--end-sales-->",
                          lambda match: match[1 if selling else 2], document, flags=re.S)
        if any(tag in document for tag in (b"<!--if-sales", b"<!--else-sales", b"<!--end-sales")):
            raise RuntimeError(f"Invalid sales variant in {path}")
        link = b'href="' + path.encode() + b'"'
        layout = (legal_layout.replace(link, link + b' aria-current="page"', 1)
                  .replace(b"<!-- legal-title -->", title.encode())
                  .replace(b"<!-- legal-document -->", document)
                  .replace(newspaper_price_marker, newspaper_price)
                  .replace(book_price_marker, book_price))
        legal_pages[path] = full_page(layout, b"<!-- legal-body -->")
    if selling:
        # Approval of the live offer covers the exact related policies too.
        versions = " ".join(path + "=" + sha256(html).hexdigest()
                            for path, html in sorted(legal_pages.items()) if path != "/oferta")
        legal_pages["/oferta"] += f"\n<!-- policies {versions} -->".encode()
    return (
        full_page(picker, b"<!-- gift-picker-body -->"),
        full_page(shelf.replace(book_price_marker, book_price), b"<!-- books-page-body -->"),
        page.replace(newspaper_price_marker, newspaper_price),
        full_page(admin.replace(b"<!-- admin-passkey-client -->", passkey_client), b"<!-- private-admin-body -->"),
        full_page(admin_login.replace(b"<!-- admin-passkey-client -->", passkey_client), b"<!-- admin-login-body -->"),
        full_page(customer.replace(b'="ACCOUNT_LOGO"', b'="' + logo[1] + b'"'), b"<!-- customer-account-body -->"),
        legal_pages,
    )


@cache
def customer_script_sources(demo, creative):
    """Hash only bundled inline scripts, never a response containing customer data."""
    templates = site_templates(creative=creative)
    hashes = set()
    for index in (0, 1, 2, 5):
        markup = templates[index] if demo else strip_postcard_demo(templates[index])
        for script in re.findall(rb'<script(?: id="book-questionnaire-script")?>(.*?)</script>', markup, re.S):
            # Browsers normalize line endings before computing CSP hashes.
            code = script.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
            value = base64.b64encode(sha256(code).digest()).decode("ascii")
            hashes.add(f"'sha256-{value}'")
    return " ".join(sorted(hashes))


@cache
def administrator_wordmark():
    logo = Path(__file__).resolve().parent / "assets" / "storefront" / (
        "fb6e8158303acdd843ce5f8fd15f7c2a04a46b8b334872c3cd5815a954ae7332.png")
    return b"data:image/png;base64," + base64.b64encode(logo.read_bytes())


def book_page(volume, *, creative=False):
    settings = {"selected": volume, "default": BOOK_DEFAULT_VOLUME, "volumes": BOOK_VOLUMES}
    selection = b'<script type="application/json" id="book-selection">' + json.dumps(settings, ensure_ascii=False).encode() + b"</script>"
    title = f"<title>Анкета для книги «{BOOK_VOLUMES[volume][0]}» — Допустим,</title>".encode()
    markup = re.sub(rb"<title>[^<]*</title>", lambda _match: title, site_templates(creative=creative)[2], count=1)
    markup = re.sub(rb'<meta name="description" content="[^"]*">', b'<meta name="robots" content="noindex, nofollow">', markup, count=1)
    return (markup
            .replace(b'<html lang="ru">', b'<html lang="ru" data-book-route>', 1)
            .replace(b"<!-- book-selection -->", selection, 1)
            .replace(b"<!-- book-price -->", format_ruble_price(BOOK_PRICE_RUB)))


def digest(value):
    return sha256(value.encode()).hexdigest()


def email_address(value):
    value = value.strip().lower() if isinstance(value, str) else ""
    if len(value) > 254 or not EMAIL.fullmatch(value) or len(value.split("@")[0]) > 64:
        raise RequestError(400, "email")
    return value


def allowed_emails(variable):
    """Return exact mailboxes only. A single invalid entry closes the whole list."""
    try:
        accounts = {email_address(item) for item in os.environ.get(variable, "").split(",")}
    except RequestError:
        return set()
    for address in accounts:
        local, domain = address.split("@")
        if ("*" in address or ".." in local or local.startswith(".") or local.endswith(".")
                or any(len(label) > 63 or label.startswith("-") or label.endswith("-")
                       for label in domain.split("."))):
            return set()
    return accounts


def image_or_pdf(value, signature, limit):
    if not isinstance(value, str) or len(value) > limit:
        raise RequestError(400, "order")
    try:
        valid = base64.b64decode(value, validate=True).startswith(signature)
    except ValueError:
        valid = False
    if not valid:
        raise RequestError(400, "order")



def crossword_rows(rows):
    """Only plain Russian answers. No customer content enters the text model."""
    import unicodedata
    if not isinstance(rows, list) or not 3 <= len(rows) <= 10:
        raise RequestError(400, "crossword_count")
    pairs, seen, hints = [], set(), set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"answer", "clue"} or any(
                not isinstance(item, str) or len(item) > 160 for item in row.values()):
            raise RequestError(400, "crossword_input")
        answer = unicodedata.normalize("NFC", row["answer"]).strip()
        clue = " ".join(unicodedata.normalize("NFC", row["clue"]).split())
        if not re.fullmatch(r"[а-яёА-ЯЁ]+(?:[ \-‑–]+[а-яёА-ЯЁ]+)*", answer):
            raise RequestError(400, "crossword_answer")
        word = re.sub(r"[ \-‑–]", "", answer.upper()).replace("Ё", "Е")
        if not 3 <= len(word) <= 15:
            raise RequestError(400, "crossword_answer")
        key = re.sub(r"[\W_]", "", clue.casefold().replace("ё", "е"))
        if not 3 <= len(clue) <= 48 or not key or any(
                unicodedata.category(c)[0] == "C" or c in "<>" or ord(c) > 0xffff for c in clue):
            raise RequestError(400, "crossword_clue")
        if word in seen or key in hints:
            raise RequestError(400, "crossword_repeat")
        seen.add(word)
        hints.add(key)
        pairs.append({"answer": word, "clue": clue})
    return pairs


def crossword_cells(x, y, down, word):
    for i, char in enumerate(word):
        yield (x if down else x+i, y+i if down else y), char


def crossword_fit(board, x, y, down, word):
    dx, dy = (0, 1) if down else (1, 0)
    if (x-dx, y-dy) in board or (x+dx*len(word), y+dy*len(word)) in board:
        return None
    overlaps = 0
    additions = {}
    for (a, b), ch in crossword_cells(x, y, down, word):
        if (a, b) in board:
            old, axis = board[a, b]
            if old != ch or axis == down or axis is None:
                return None
            overlaps += 1
            additions[a, b] = (ch, None)
        else:
            if (a-dy, b-dx) in board or (a+dy, b+dx) in board:
                return None
            additions[a, b] = (ch, down)
    if board and not overlaps:
        return None
    return overlaps, additions


def make_crossword(rows):
    pairs = crossword_rows(rows)
    # Explore alternative crossings and word orders, with a deterministic work bound.
    left = sorted(range(len(pairs)), key=lambda i: -len(pairs[i]["answer"]))
    budget = 24000

    def solve(board, placed, todo):
        nonlocal budget
        if not todo:
            x0, y0 = map(min, zip(*board))
            return [dict(pairs[i], x=x-x0, y=y-y0, down=d) for i, x, y, d in placed]
        choices = []
        for i in todo:
            word = pairs[i]["answer"]
            for (a, b), (letter, axis) in board.items():
                if axis is None:
                    continue
                for j, char in enumerate(word):
                    if letter != char:
                        continue
                    budget -= 1
                    if budget < 0:
                        return None
                    x, y, d = (a-j, b, False) if axis else (a, b-j, True)
                    fit = crossword_fit(board, x, y, d, word)
                    if fit:
                        hits, tiles = fit
                        xs, ys = zip(*(board.keys() | tiles.keys()))
                        w, h = max(xs)-min(xs)+1, max(ys)-min(ys)+1
                        if max(w, h) <= 15:
                            choices.append(((-hits, max(w, h), w*h, -len(word), i, x, y, d), tiles))
        done = set()
        for score, tiles in sorted(choices, key=lambda item:item[0]):
            step = score[4:]
            if step in done:
                continue
            done.add(step)
            result = solve(board | tiles, placed+[step], [k for k in todo if k != step[0]])
            if result or budget < 0:
                return result
        return None

    first = left[0]
    _, initial = crossword_fit({}, 0, 0, False, pairs[first]["answer"])
    solution = solve(initial, [(first, 0, 0, False)], left[1:])
    if not solution:
        raise RequestError(400, "crossword_layout")
    return solution


def checked_crossword(entries):
    # Independently validate the serialized placement, including replay from a paid render.
    if not isinstance(entries, list) or not 3 <= len(entries) <= 10:
        raise RequestError(400, "crossword_count")
    board = {}
    pairs = []
    for row in entries:
        if not isinstance(row, dict) or set(row) != {"answer", "clue", "x", "y", "down"}:
            raise RequestError(400, "crossword_input")
        x, y, d, word = (row[k] for k in ("x", "y", "down", "answer"))
        if type(x) is not int or type(y) is not int or type(d) is not bool or not (
                isinstance(word, str) and re.fullmatch("[А-Я]{3,15}", word)) or not (
                0 <= x <= 15-(1 if d else len(word)) and 0 <= y <= 15-(len(word) if d else 1)):
            raise RequestError(400, "crossword_input")
        fit = crossword_fit(board, x, y, d, word)
        if not fit:
            raise RequestError(400, "crossword_layout")
        board.update(fit[1])
        pairs.append({"answer": word, "clue": row["clue"]})
    if crossword_rows(pairs) != pairs or tuple(map(min, zip(*board))) != (0, 0):
        raise RequestError(400, "crossword_input")
    return entries



def validate_snapshot(body):
    order_id, title, theme = (body.get(key) for key in ("id", "title", "theme"))
    if not isinstance(order_id, str) or not ORDER_ID.fullmatch(order_id):
        raise RequestError(400, "order")
    if not isinstance(title, str) or not title.strip() or len(title) > 160 or theme not in THEMES:
        raise RequestError(400, "order")
    pages = body.get("pages")
    if not isinstance(pages, list) or not 1 <= len(pages) <= NEWSPAPER_PAGE_LIMIT:
        raise RequestError(400, "order")
    checked = []
    for page in pages:
        if not isinstance(page, dict):
            raise RequestError(400, "order")
        jpeg, alt, text = (page.get(key) for key in ("jpeg", "alt", "text"))
        image_or_pdf(jpeg, b"\xff\xd8\xff", 4 * 1024 * 1024)
        if not isinstance(alt, str) or len(alt) > 300 or not isinstance(text, str) or len(text) > 16000:
            raise RequestError(400, "order")
        checked.append({"jpeg": jpeg, "alt": alt, "text": text})
    image_or_pdf(body.get("pdf"), b"%PDF-", ORDER_LIMIT)
    content = {"pages": checked, "pdf": body["pdf"]}
    if "crossword" in body:
        content["crossword"] = checked_crossword(body["crossword"])
    if body.get("video") is not None:
        content["video"] = validate_cover_video(body["video"])
    if body.get("videos") is not None:
        videos = body["videos"]
        if content.get("video") or not isinstance(videos,list) or len(videos)>7:
            raise RequestError(400, "video")
        content["videos"] = []
        indices = set()
        for entry in videos:
            index = entry.get("page") if isinstance(entry,dict) else None
            if type(index) is not int or not 0<=index<len(pages) or index in indices:
                raise RequestError(400, "video")
            indices.add(index)
            content["videos"].append({"page":index, **validate_cover_video(entry)})
    return order_id, title.strip(), theme, json.dumps(content, ensure_ascii=False)


def validate_cover_video(video):
    if not isinstance(video, dict):
        raise RequestError(400, "video")
    mp4, frame = video.get("mp4"), video.get("frame")
    width, height = video.get("width"), video.get("height")
    if not isinstance(mp4, str) or len(mp4) > 4 * ((CLIP_LIMIT + 2) // 3):
        raise RequestError(400, "video")
    try:
        binary = base64.b64decode(mp4, validate=True)
    except ValueError:
        raise RequestError(400, "video") from None
    if len(binary)>CLIP_LIMIT or binary[4:8]!=b"ftyp":
        raise RequestError(400, "video")
    if (not isinstance(frame, dict) or type(width) is not int or type(height) is not int
            or not 0 < width <= 2000 or not 0 < height <= 2000):
        raise RequestError(400, "video")
    x, y, w, h = (frame.get(key) for key in ("x","y","w","h"))
    if (any(type(n) is not int for n in (x,y,w,h)) or min(x,y) < 0
            or min(w,h) < 1 or x+w > width or y+h > height):
        raise RequestError(400, "video")
    bounds = {"x": x, "y": y, "w": w, "h": h}
    if frame.get("crop") is True:
        bounds["crop"] = True
    return {"mp4": mp4, "frame": bounds}



def mail_usage(db, now):
    # Rolling window. No recipient addresses or IPs in this counter.
    db.execute("DELETE FROM mail_budget WHERE reserved<=?", (now-86400,))
    return db.execute("""SELECT count(*), count(CASE WHEN kind IN ('login','signup') THEN 1 END),
                         count(CASE WHEN kind='signup' THEN 1 END) FROM mail_budget""").fetchone()


def temporary_rejection(error):
    if isinstance(error, smtplib.SMTPRecipientsRefused):
        return bool(error.recipients) and all(400 <= code < 500 for code, _ in error.recipients.values())
    if isinstance(error, smtplib.SMTPResponseException):
        return 400 <= error.smtp_code < 500
    # Connection failures before handing off DATA are safe to retry.
    # An interrupted handoff is wrapped separately in MailDeliveryUncertain.
    return not isinstance(error, (smtplib.SMTPNotSupportedError, ssl.SSLCertVerificationError))


def deliver_newspaper(site, db, owner, identifier, *, paid=False):
    state, retry = "sent", False
    try:
        site.send_ready("newspaper", owner, identifier)
    except MailDeliveryUncertain:
        state = "uncertain"
    except OSError as error:
        state = "failed"
        retry = paid and temporary_rejection(error)
    stamp = int(time.time())
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""SELECT attempts FROM newspaper_mail_delivery
                            WHERE email=? AND id=? AND state='sending'""", (owner, identifier)).fetchone()
        if not row:
            return
        due = 0
        if retry and row["attempts"] < len(MAIL_RETRIES):
            state, due = "retry", stamp + MAIL_RETRIES[row["attempts"]]
        db.execute("""UPDATE newspaper_mail_delivery SET state=?,updated=?,attempts=attempts+1,next_try=?
                      WHERE email=? AND id=?""", (state, stamp, due, owner, identifier))
        if state == "sent":
            notify_result(db, "newspaper", owner, identifier, stamp)
    if state != "sent":
        print(f"Newspaper mail {state} for order {identifier}", file=sys.stderr, flush=True)


class StorefrontAccess:
    """A shared viewing pass, independent of customer and administrator sessions."""

    def __init__(self, verifier):
        self.salt, self.expected = (bytes.fromhex(value) for value in verifier)
        self.lock = threading.Lock()
        self.attempts = {}
        self.slots = threading.BoundedSemaphore(2)

    @classmethod
    def from_service(cls):
        """Keep the private store closed even outside its systemd unit."""
        directory = os.getenv("CREDENTIALS_DIRECTORY")
        if not directory:
            # Offline checks have neither deployed material nor a working pass.
            # A service with a removed credential must not come up misconfigured.
            if os.getenv("INVOCATION_ID"):
                raise ValueError("Missing private store credential")
            return cls((secrets.token_hex(16), secrets.token_hex(32)))
        try:
            values = json.loads((Path(directory) / VIEW_CREDENTIAL).read_text(encoding="ascii"))
            if (isinstance(values, list) and len(values) == 2
                    and all(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{%d}" % length, value)
                            for value, length in zip(values, (32, 64)))):
                return cls(values)
        except (OSError, ValueError):
            pass
        raise ValueError("Invalid private store credential")

    def check(self, client, password):
        now = time.monotonic()
        with self.lock:
            if len(self.attempts) >= 2048:
                self.attempts = {ip: item for ip, item in self.attempts.items() if item[0] > now}
            expiry, count = self.attempts.get(client, (0, 0))
            if expiry <= now:
                expiry, count = now + 300, 0
            if count >= 10 or (len(self.attempts) >= 2048 and client not in self.attempts):
                raise RequestError(429, "access_rate")
            self.attempts[client] = expiry, count + 1
        if not self.slots.acquire(blocking=False):
            raise RequestError(429, "access_rate")
        try:
            actual = pbkdf2_hmac("sha256", password.encode(), self.salt, 600_000)
            valid = hmac.compare_digest(self.expected, actual)
        finally:
            self.slots.release()
        if valid:
            with self.lock:
                self.attempts.pop(client, None)
        return valid

    def ticket(self, server, expires):
        signature = server.proof("storefront-view", f"{self.expected.hex()}:{expires}")
        return f"{expires}.{signature}"

    def valid(self, server, header):
        cookies = SimpleCookie()
        try:
            cookies.load(header)
        except CookieError:
            return False
        item = cookies.get(ACCESS_COOKIE)
        if not item or not re.fullmatch(r"[0-9]{10}\.[0-9a-f]{64}", item.value):
            return False
        expires = int(item.value[:10])
        return expires > time.time() and hmac.compare_digest(item.value, self.ticket(server, expires))


ACCESS_PAGE = """<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#fcfbf9">
<title>Закрытый просмотр — Допустим,</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;
background:#fcfbf9;color:#262321;font:1rem/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
padding:max(26px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) max(26px,env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left))}
main{width:min(100%,390px);min-width:0}
.brand{font-size:1.35rem;font-weight:750;letter-spacing:-.043em}
.brand span{color:#963133}
h1{font:400 clamp(1.86rem,6.6vw,2.4rem)/1.12 Georgia,serif;letter-spacing:-.043em;margin:40px 0 24px}
label{font-weight:550;font-size:.9rem}
input,button{display:block;width:100%;min-width:0;min-height:54px;font:inherit;padding:12px 16px;touch-action:manipulation}
input{border:1px solid #bdb5b0;border-radius:15px;margin:8px 0 0;background:white;caret-color:#652e36;color:inherit}
input:focus{border-color:#652e36;outline:none;box-shadow:0 0 0 3px #652e3619}
button{cursor:pointer;border:none;background:#652e36;color:white;border-radius:28px;font-weight:600;margin-top:16px}
button:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid #652e36;outline-offset:3px}
.notice{color:#655e58;margin:15px auto 0;font-size:.885rem;text-wrap:pretty}
details{margin-top:7px;color:#49433e;font-size:.9rem;overflow-wrap:anywhere}
summary{display:flex;align-items:center;gap:8px;min-height:44px;width:fit-content;padding-inline-end:6px;cursor:pointer;font-weight:550;list-style:none}
summary::-webkit-details-marker{display:none}
summary::after{content:"";width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:translateY(-2px) rotate(45deg)}
details[open] summary::after{transform:translateY(2px) rotate(225deg)}
a,summary{color:#652e36;text-underline-offset:3px}
details p{margin:0 0 12px}details p:first-of-type{margin-top:8px}
@media (max-height:560px){h1{margin-top:20px;margin-bottom:16px}}
@media(prefers-reduced-motion:no-preference){summary::after{transition:transform .15s ease-out}}
@media(hover:hover){button:hover{background:#53222a}}
@media(prefers-reduced-motion:no-preference){button{transition:transform .15s ease-out,background-color .15s}button:active{transform:scale(.97)}}
[role=alert]{color:#932431;margin:10px 0;font-size:.94rem}
</style></head>
<body><main><div class="brand">Допустим<span>,</span></div><h1>Закрытый просмотр</h1>
<form action="/access" method="post">
<input type="hidden" name="next" value="RETURN_PATH">
<label for="view-code">Пароль для просмотра</label>
<input id="view-code" aria-describedby="cookie-info" type="password" name="password" autocomplete="current-password" maxlength="128" required>
<!-- message -->
<button type="submit">Открыть сайт</button></form>
<p class="notice" id="cookie-info">После входа технический cookie сохранит доступ на 12 часов. Пароль в нём не хранится.</p>
<details id="privacy" NOTICE_STATE><summary>Как мы используем данные</summary>
<p>Правила закрытого просмотра. Оператор — ИП Садратинов Александр Сергеевич. Мы проверяем пароль и ограничиваем число попыток, чтобы защитить сайт. Рекламы и сторонней аналитики нет.</p>
<p>Сервер в России обрабатывает IP-адрес, время, путь запроса и технические сведения о браузере. Основание — законный интерес в защите сайта при соблюдении ваших прав. Журналы веб-сервера сменяются ежедневно, сохраняются до 14 предыдущих журналов.</p>
<p>После проверки пароля в браузере сохраняется <code>__Host-dopustim_view</code>. Он даёт доступ к просмотру сайта, но не к заказам. Для досрочного выхода из закрытого просмотра удалите этот cookie в настройках браузера. Если запретить cookie, доступ не сохранится.</p>
<p>Запросить информацию о своих данных, их исправление, блокирование или удаление можно по адресу <a href="mailto:noreply@dopustim-story.ru">noreply@dopustim-story.ru</a>. Вы вправе обратиться в Роскомнадзор или в суд.</p>
</details></main></body></html>"""


class SiteServer(ThreadingHTTPServer):
    def __init__(self, port, data, origin, demo):
        self.origin = origin
        self.host_header = urlsplit(origin).netloc
        self.secure = origin.startswith("https://")
        self.demo = demo
        if demo:
            # The public release does not need or load the local postcard editor.
            import postcard_demo
            self.postcard_demo = postcard_demo
            self.postcards = postcard_demo.DemoPostcards()
        admin = os.environ.get("NEWSPAPER_ADMIN_EMAIL", "").strip()
        self.admin_email = email_address(admin) if admin else None
        # Only the configured origin is authoritative; never use Host or a request flag.
        # An incomplete client setup must NOT fall back to the creative preview, even
        # if its old key, queued jobs and allowlist are present in the environment.
        self.preview_host = not demo and origin == PRIVATE_PREVIEW_ORIGIN
        client_settings = "DOPUSTIM_CLIENT_ACCESS" in os.environ or "DOPUSTIM_CLIENT_EMAILS" in os.environ
        client_site = self.preview_host and client_settings
        self.preview_accounts = allowed_emails("DOPUSTIM_CLIENT_EMAILS" if client_site else "DOPUSTIM_PREVIEW_EMAILS")
        self.client_access = (client_site and os.environ.get("DOPUSTIM_CLIENT_ACCESS") == "1"
                              and bool(self.preview_accounts))
        # A separate, owner-only questionnaire rehearsal. No checkout, admin,
        # order writes, access to past preview orders or creative jobs.
        self.form_preview = (self.preview_host and not client_settings
                             and os.getenv("DOPUSTIM_FORMS_PREVIEW") == "1"
                             and os.getenv("DOPUSTIM_PAYMENT_MODE", "off") == "off"
                             and len(self.preview_accounts) == 1)
        self.public_site = not demo and origin == PUBLIC_STOREFRONT_ORIGIN
        self.storefront_access = StorefrontAccess.from_service() if self.public_site else None
        public_open = self.public_site and not client_settings
        self.public_registration = public_open and os.environ.get("DOPUSTIM_PUBLIC_REGISTRATION", "1") == "1"
        # Manual production. Never read old provider credentials, even on the preview host.
        self.polza = None
        self.creative_preview = False
        self.admin_keys = AdminPasskeys(self.admin_email, origin) if self.admin_email and not self.form_preview else None
        # Keep customer records, passkeys, login challenges and queued AI jobs isolated.
        self.database = data / ("demo.sqlite3" if demo else "client.sqlite3" if client_site else
                                "form-preview.sqlite3" if self.form_preview else
                                "preview.sqlite3" if self.preview_host else "site.sqlite3")
        if client_site and os.getenv("DOPUSTIM_PAYMENT_MODE") == "test":
            self.database = data / "payments-test.sqlite3"
        self.preview_file = self.database.with_suffix(".reader-test.sqlite3")
        self.inbox = data / "demo-mail"
        if demo:
            self.inbox.mkdir(parents=True, exist_ok=True)
        else:
            self.smtp_host = os.environ["NEWSPAPER_SMTP_HOST"]
            self.sender = email_address(os.environ["NEWSPAPER_SMTP_FROM"])
            self.smtp_user = os.environ.get("NEWSPAPER_SMTP_USER", "")
            self.smtp_password = os.environ.get("NEWSPAPER_SMTP_PASSWORD", "")
            if bool(self.smtp_user) != bool(self.smtp_password):
                raise ValueError("Configure both SMTP credentials or neither")
            self.smtp_tls = os.environ.get("NEWSPAPER_SMTP_MODE", "ssl")
            if self.smtp_tls not in ("ssl", "starttls"):
                raise ValueError("NEWSPAPER_SMTP_MODE must be ssl or starttls")
            self.smtp_port = int(os.environ.get("NEWSPAPER_SMTP_PORT", "465" if self.smtp_tls == "ssl" else "587"))
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            db.executescript(ADMIN_SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            if not any(r["name"] == "generation" for r in db.execute("PRAGMA table_info(newspaper_gifts)")):
                db.execute("ALTER TABLE newspaper_gifts ADD COLUMN generation INTEGER NOT NULL DEFAULT 0")
            fields = {r["name"] for r in db.execute("PRAGMA table_info(newspaper_mail_delivery)")}
            for name in ("attempts", "next_try", "manual_at", "revision", "revised_at", "creative_used_at"):
                if name not in fields:
                    db.execute(f"ALTER TABLE newspaper_mail_delivery ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE INDEX IF NOT EXISTS mail_due ON newspaper_mail_delivery(state,next_try)")
            db.execute("INSERT OR IGNORE INTO settings VALUES ('login_key',?)", (secrets.token_hex(32),))
            self.login_key = bytes.fromhex(db.execute("SELECT value FROM settings WHERE name='login_key'").fetchone()[0])
        self.mail_lock = threading.Lock()
        self.next_mail = 0.
        self.login_workers = ThreadPoolExecutor(max_workers=4, thread_name_prefix="login")
        self.daily_voice_requests = int(os.environ.get("NEWSPAPER_DAILY_VOICE_REQUESTS", "400"))
        self.daily_text_edits = int(os.environ.get("NEWSPAPER_DAILY_TEXT_EDITS", "120"))
        self.clamd_socket = "" if demo else os.environ.get("NEWSPAPER_CLAMD_SOCKET", "")
        self.upload_slots = threading.BoundedSemaphore(2)
        self.dictation_socket = os.getenv("DOPUSTIM_DICTATION_SOCKET", "")
        self.dictation_slot = threading.BoundedSemaphore(1)
        self.videos = VideoQueue(self.connect, self.polza,
                                 int(os.environ.get("NEWSPAPER_DAILY_VIDEOS","60")))
        self.payments = None
        super().__init__(("127.0.0.1", port), Handler)
        try:
            if not demo and os.getenv("DOPUSTIM_PAYMENT_MODE", "off") != "off":
                import payments
                self.payments = payments.configure(self, globals())
            self.configure_storefront()
            if self.payments:
                self.payments.start()
        except BaseException:
            super().server_close()
            self.login_workers.shutdown(wait=True)
            raise
        self.cleanup_at = 0
        self.service_actions()

    def configure_storefront(self):
        # The release branch, an allowlist change or a checkout flag alone can
        # never remove the viewing pass. Only the canonical host may opt in.
        if self.demo:
            return
        selection = os.getenv("DOPUSTIM_PUBLIC_LAUNCH", "closed")
        if selection == "closed":
            if self.public_site and self.checkout_open:
                raise ValueError("The live store is still private")
            return
        if not (selection in ("open", "pause") and self.public_site and self.public_registration
                and self.payments and self.payments.mode == "live"
                and self.checkout_open == (selection == "open")):
            raise ValueError("Inconsistent storefront configuration")
        # Never strand existing buyers behind the viewing pass during a sales pause.
        self.storefront_access = None

    def remove_requests(self, db, now, *, email=None, product=None, cancel=False):
        # Caller holds the write lock. Roll back deletion if the journal cannot be written.
        if not db.in_transaction or (email is None and (cancel or product is not None)):
            raise ValueError("Invalid request cleanup scope")
        where, values = "created<=?", [now - REQUEST_LIFETIME]
        if email is not None:
            where, values = "email=? AND product=?", [email, product]
            if not cancel:
                where += " AND created<=?"
                values.append(now - REQUEST_LIFETIME)
        rows = db.execute("DELETE FROM product_requests WHERE " + where + " RETURNING email", values)
        reason = "cancelled" if cancel else "expired"
        db.executemany("INSERT INTO request_removals(subject,removed,reason) VALUES (?,?,?)",
                       ((self.proof("request-removal", row["email"]), now, reason) for row in rows))

    def service_actions(self):
        if not (self.public_site or self.form_preview) or time.monotonic() < self.cleanup_at:
            return
        self.cleanup_at = time.monotonic() + 60
        now = int(time.time())
        if self.preview_file.is_file():
            try:
                with closing(self.preview_db()) as preview, preview:
                    preview.execute("DELETE FROM preview WHERE expires<=?", (now,))
            except sqlite3.Error:
                # The read API independently refuses every expired token.
                print("Reader preview cleanup unavailable", file=sys.stderr, flush=True)
        try:
            with closing(self.connect()) as db, db:
                # Age out stale sessions even if nobody signs in. Keep deletion
                # evidence for three calendar years, independently of the account.
                db.execute("BEGIN IMMEDIATE")
                db.execute("DELETE FROM voice_usage WHERE day<?", (now // 86400,))
                self.remove_requests(db, now)
                db.execute("""DELETE FROM request_removals
                              WHERE removed <= CAST(strftime('%s', ?, 'unixepoch', '-3 years') AS INTEGER)""", (now,))
                for table, field, limit in (("sessions", "expires", 0),
                                            ("mail_budget", "reserved", 86400),
                                            ("public_signup_sends", "sent", LOGIN_RATE_WINDOW),
                                            ("sends", "sent", LOGIN_RATE_WINDOW),
                                            ("admin_password_codes", "expires", 0),
                                            ("challenges", "expires", 0)):
                    if db.execute(f"SELECT 1 FROM {table} WHERE {field}<=? LIMIT 1", (now - limit,)).fetchone():
                        db.execute(f"DELETE FROM {table} WHERE {field}<=?", (now - limit,))
        except sqlite3.Error:
            # Read endpoints still filter by expiry. Retry physical deletion next minute.
            print("Public data expiry unavailable", file=sys.stderr, flush=True)

    @property
    def synthetic_checkout(self):
        # --demo always uses the loopback origin, .test addresses and its own database.
        # This is not a switch for accepting production orders.
        return self.demo

    @property
    def checkout_open(self):
        return bool(self.payments and self.payments.enabled)

    @property
    def intake_enabled(self):
        if self.payments:
            return self.checkout_open
        return self.synthetic_checkout or self.creative_preview or self.client_access

    @property
    def legal_pages(self):
        # Only the configured server may select the sales edition. Never use URL parameters.
        if self.checkout_open and self.payments.mode == "live":
            return site_templates(selling=True)[6]
        return site_templates(creative=self.creative_preview)[6]

    @property
    def questionnaires_enabled(self):
        return self.intake_enabled or self.form_preview

    @property
    def dictation_available(self):
        if not self.questionnaires_enabled or not self.dictation_socket:
            return False
        path = Path(self.dictation_socket)
        try:
            return path.is_absolute() and path.is_socket() and os.access(path, os.W_OK)
        except OSError:
            return False

    def private_access(self, address):
        return (self.form_preview or self.creative_preview or self.client_access) and address in self.preview_accounts

    def prepare_edition(self, body, *, reserve=None, reserve_horoscope=None):
        # Keep the entire manuscript local, including private preview.
        return local_edition(body, demo=self.demo)

    def server_close(self):
        if self.payments:
            self.payments.close()
        super().server_close()
        self.login_workers.shutdown(wait=True)

    def connect(self):
        db = sqlite3.connect(self.database)
        db.execute("PRAGMA foreign_keys=ON")
        db.row_factory = sqlite3.Row
        return db

    def preview_db(self, *, create=False):
        # Keep the rehearsal out of the customer database and order backups.
        db = sqlite3.connect(self.preview_file, timeout=3)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA secure_delete=ON")
            if create:
                db.executescript("""
                    PRAGMA auto_vacuum=FULL;
                    CREATE TABLE IF NOT EXISTS preview (
                        slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, volume TEXT NOT NULL,
                        expires INTEGER NOT NULL, pages INTEGER NOT NULL, readable INTEGER NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS page (
                        position INTEGER PRIMARY KEY, jpeg BLOB NOT NULL, prose TEXT, heading TEXT,
                        slot INTEGER NOT NULL DEFAULT 1 REFERENCES preview(slot) ON DELETE CASCADE
                    );
                    CREATE TABLE IF NOT EXISTS letter (
                        slot INTEGER PRIMARY KEY REFERENCES preview(slot) ON DELETE CASCADE,
                        recipient TEXT NOT NULL, suggested TEXT NOT NULL, version INTEGER NOT NULL,
                        movie TEXT NOT NULL, size INTEGER NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS movie_parts (
                        position INTEGER PRIMARY KEY, content BLOB NOT NULL,
                        slot INTEGER NOT NULL DEFAULT 1 REFERENCES preview(slot) ON DELETE CASCADE
                    );
                """)
            return db
        except Exception:
            db.close()
            raise

    def preview_token(self, identifier):
        # Reopen the link after refresh, without persisting the access token.
        value = self.proof("book-preview-v1", identifier)
        return base64.urlsafe_b64encode(bytes.fromhex(value)).decode().rstrip("=")


    def proof(self, challenge, code):
        return hmac.new(self.login_key, f"{challenge}:{code}".encode(), sha256).hexdigest()

    def send_login(self, address, code, link):
        if self.demo:
            name = digest(address)
            target = self.inbox / (name + ".json")
            temp = self.inbox / (name + ".tmp")
            temp.write_text(json.dumps({"email": address, "code": code, "link": link, "sent": time.time()}), encoding="utf-8")
            temp.replace(target)
            return
        message = EmailMessage()
        message["From"] = formataddr(("Допустим,", self.sender))
        message["To"] = address
        message["Subject"] = "Вход в «Допустим,»" if link else "Код для управления заказами «Допустим,»"
        message["Date"] = formatdate(localtime=True)
        message["Message-ID"] = make_msgid(domain=urlsplit(self.origin).hostname)
        if link:
            message.set_content(
                f"Код для входа: {code}\n\nИли откройте одноразовую ссылку:\n{link}\n\n"
                "Код и ссылка действуют 15 минут. Если вы не запрашивали вход, письмо можно проигнорировать."
            )
        else:
            message.set_content(
                f"Код для входа в управление заказами: {code}\n\n"
                "Введите код на сайте в том же браузере в течение 5 минут. Никому его не передавайте. "
                "Если вы не запрашивали этот код, проверьте доступ к почте и свяжитесь с администратором."
            )
        self.send_mail(message)

    def send_mail(self, message):
        if self.preview_host and not self.private_access(str(message["To"])):
            raise OSError("Private recipient unavailable")
        context = ssl.create_default_context()
        smtp_class = smtplib.SMTP_SSL if self.smtp_tls == "ssl" else smtplib.SMTP
        options = {"context": context} if self.smtp_tls == "ssl" else {}
        smtp = smtp_class(self.smtp_host, self.smtp_port, timeout=12, **options)
        try:
            if self.smtp_tls == "starttls":
                smtp.starttls(context=context)
            if self.smtp_user:
                smtp.login(self.smtp_user, self.smtp_password)
            # Shared by sign-in, newspaper and book workers. Never sleep in a DB transaction.
            with self.mail_lock:
                delay = self.next_mail - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                self.next_mail = time.monotonic() + MAIL_INTERVAL
            try:
                smtp.send_message(message)
            except (smtplib.SMTPRecipientsRefused, smtplib.SMTPResponseException):
                raise
            except OSError as error:
                raise MailDeliveryUncertain from error
        finally:
            smtp.close()

    def gift_signature(self, identifier, generation):
        purpose = "newspaper-gift-v1" if not generation else f"newspaper-gift-v2-{generation}"
        return self.proof(purpose, identifier)

    def gift_url(self, identifier, generation=0):
        # The fragment stays out of HTTP request URLs and referrers.
        return f"{self.origin}/gift#{identifier}.{self.gift_signature(identifier, generation)}"

    def send_ready(self, product, address, identifier):
        pdf = gift_url = None
        revised = False
        if product == "newspaper":
            with closing(self.connect()) as db:
                row = db.execute("""SELECT g.revoked,g.expires,g.generation,o.content,m.revision FROM newspaper_gifts g
                    JOIN orders o USING(email,id) LEFT JOIN newspaper_mail_delivery m USING(email,id)
                    WHERE g.email=? AND g.id=?""",(address,identifier)).fetchone()
                if not result_valid(db, product, address, identifier):
                    raise OSError("Result expired")
                if row and row["expires"] > int(time.time()):
                    revised = bool(row["revision"])
                    pdf = base64.b64decode(json.loads(row["content"])["pdf"])
                    if not row["revoked"]:
                        gift_url = self.gift_url(identifier, row["generation"])
        item = {"newspaper": "газета", "book": "книга"}[product]
        subject = "Исправленная версия вашей газеты готова" if revised else f"Ваша подарочная {item} готова"
        message = EmailMessage()
        message["From"] = formataddr(("Допустим,", "noreply@example.test" if self.demo else self.sender))
        message["To"] = address
        message["Subject"] = subject
        message["Date"] = formatdate(localtime=True)
        message["Message-ID"] = make_msgid(domain=urlsplit(self.origin).hostname)
        order_url = f"{self.origin}/{product}?order={identifier}"
        hint = "Войдите с этой почтой, чтобы открыть заказ и скачать PDF."
        extra = html_extra = ""
        if pdf:
            hint = "Оригинал PDF для печати во вложении. В кабинете есть ещё одна копия."
        if gift_url:
            warning = "Перешлите получателю только подарочную ссылку. Её откроет любой, у кого она есть."
            extra = f"Подарочная газета: {gift_url}\n{warning}\n\n"
            html_extra = f'<p><a href="{escape(gift_url,quote=True)}">Листать подарочную газету</a></p><p>{warning}</p>'
        message.set_content(f"{subject}.\n\n{extra}Личный кабинет: {order_url}\n{hint}\n")
        message.add_alternative(f"""<html lang="ru"><body>
          <h1>{subject}</h1>{html_extra}
          <p><a href="{escape(order_url, quote=True)}">Открыть заказ в личном кабинете</a></p>
          <p>{hint}</p>
        </body></html>""", subtype="html")
        if pdf:
            message.add_attachment(pdf,maintype="application",subtype="pdf",filename="newspaper.pdf")
        if self.demo:
            (self.inbox.parent / f"{product}-delivery-{identifier}.eml").write_bytes(message.as_bytes())
        else:
            with closing(self.connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                if mail_usage(db, now)[0] >= MAIL_DAY:
                    raise OSError("Mail allowance exhausted")
                db.execute("INSERT INTO mail_budget VALUES (?, 'order')", (now,))
            self.send_mail(message)

    def deliver_login(self, address, code, link, challenge):
        try:
            self.send_login(address, code, link)
        except (OSError, smtplib.SMTPException, MailDeliveryUncertain):
            with closing(self.connect()) as db, db:
                db.execute("DELETE FROM challenges WHERE id=?", (challenge,))
            print("Sign-in mail unavailable", file=sys.stderr, flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "Newspaper"

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, format, *args):
        pass

    def reply(self, status, data, kind, cookie=None, headers=(), *, cache_control="no-store", head_length=None,
              referrer_policy="no-referrer"):
        if not self.server.demo and kind.startswith("text/html") and b"<!-- postcard-demo:start -->" in data:
            data = strip_postcard_demo(data)
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data) if head_length is None else head_length))
        if getattr(self, "_postcard_route", False):
            cache_control = "private, no-store"
            self.send_header("X-Robots-Tag", "noindex, nofollow, noarchive")
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", referrer_policy)
        # Only the two questionnaire documents can ask for microphone permission.
        microphone = "()"
        if (kind.startswith("text/html") and status == 200 and
                urlsplit(self.path).path.rstrip("/") in {"/book", "/newspaper", "/newspaper-archive.html"} and
                self.server.dictation_available and b'id="account-dialog"' in data):
            microphone = "(self)"
        self.send_header("Permissions-Policy", f"camera=(), geolocation=(), microphone={microphone}")
        if kind.startswith("text/html") and not any(k.lower() == "content-security-policy" for k, _ in headers):
            # Keep order content, assets and network calls on the site's own origin.
            # The newspaper uses local blobs for PDF rendering and image previews.
            scripts = customer_script_sources(self.server.demo, self.server.creative_preview)
            self.send_header("Content-Security-Policy", (
                "default-src 'self'; connect-src 'self' blob: data:; "
                "font-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                f"script-src 'self' {scripts}; script-src-attr 'none'; img-src 'self' data: blob:; "
                "media-src 'self' blob: data:; worker-src 'self' blob:; "
                "frame-src 'self' blob:; object-src 'none'; base-uri 'self'; "
                "frame-ancestors 'none'; form-action 'self'"
            ))
        if self.server.secure:
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def storefront_asset(self, name):
        match = STOREFRONT_NAME.fullmatch(name)
        if not match:
            raise RequestError(404, "missing")
        asset = STOREFRONT_ASSETS / name
        if asset.is_symlink() or not asset.is_file():
            raise RequestError(404, "missing")
        try:
            if self.command == "HEAD":
                data, head_length = b"", asset.stat().st_size
            else:
                data, head_length = asset.read_bytes(), None
        except FileNotFoundError:
            raise RequestError(404, "missing") from None
        self.reply(200, data, STOREFRONT_MIME[match[1]], head_length=head_length,
                   cache_control="private, max-age=31536000, immutable")

    def send_json(self, data, status=200, cookie=None):
        self.reply(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8", cookie)

    def read_body(self, limit):
        size = self.headers.get("Content-Length", "")
        if not size.isdecimal() or len(size) > 9 or int(size) > limit:
            raise RequestError(413, "size")
        return self.rfile.read(int(size))

    def body(self, limit=4096):
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            raise RequestError(415, "content")
        try:
            data = json.loads(self.read_body(limit))
        except (ValueError, UnicodeError, RecursionError):
            raise RequestError(400, "content") from None
        if not isinstance(data, dict):
            raise RequestError(400, "content")
        return data

    def reserve_ai_request(self, account, *, voice=False, optional=False):
        table, global_limit, account_limit, error = (
            ("voice_usage", self.server.daily_voice_requests, 40, "voice_rate") if voice else
            ("text_edit_usage", self.server.daily_text_edits, 12, "text_daily_limit")
        )
        client = digest("account:" + account)
        day = int(time.time()) // 86400
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute(f"DELETE FROM {table} WHERE day<?", (day,))
            total, own = db.execute(
                "SELECT COALESCE(SUM(requests),0), COALESCE(SUM(CASE WHEN client=? THEN requests END),0) "
                f"FROM {table} WHERE day=?", (client, day),
            ).fetchone()
            if total >= global_limit or own >= account_limit:
                if optional:
                    return False
                raise RequestError(429, error)
            db.execute(f"INSERT INTO {table} VALUES (?,?,1) "
                       "ON CONFLICT(day, client) DO UPDATE SET requests=requests+1", (day, client))

    def transcribe_answer(self):
        # A paid workflow permits dictation only. It never unlocks direct saving,
        # external text processing, or image generation.
        site = self.server
        if not site.questionnaires_enabled or (site.payments and not site.dictation_available):
            raise RequestError(403, "intake_closed")
        with closing(site.connect()) as db:
            account = self.account(db, required=True)
            self.require_declaration(db, account)
        if not site.dictation_available:
            raise RequestError(503, "voice_offline")
        if self.headers.get_content_type() != "audio/wav":
            raise RequestError(415, "voice_format")
        with self.upload_slot():
            recording = spoken_audio(self.read_body(VOICE_LIMIT))
        if not site.dictation_slot.acquire(blocking=False):
            raise RequestError(429, "voice_busy")
        try:
            self.reserve_ai_request(account, voice=True)
            # spoken_audio accepted only canonical 16 kHz mono PCM. No user
            # identity, order data, URL or media container reaches the worker.
            pcm = memoryview(recording)[44:]
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(35)
                client.connect(site.dictation_socket)
                client.sendall(len(pcm).to_bytes(4, "big"))
                client.sendall(pcm)
                with client.makefile("rb") as stream:
                    header = stream.read(4)
                    length = int.from_bytes(header, "big")
                    if len(header) != 4 or length > 32768:
                        raise RequestError(503, "voice_unavailable")
                    answer = stream.read(length)
                    if len(answer) != length:
                        raise RequestError(503, "voice_unavailable")
                    text = " ".join(answer.decode("utf-8").split())
        except (OSError, UnicodeError):
            raise RequestError(503, "voice_unavailable") from None
        finally:
            site.dictation_slot.release()
        if not any(char.isalnum() for char in text):
            raise RequestError(422, "voice_empty")
        self.send_json({"text": text})

    def session_token(self, name="newspaper_session"):
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            return ""
        token = cookies.get(name)
        return digest(token.value) if token and TOKEN.fullmatch(token.value) else ""

    def session_cookie(self, token="", age=0):
        secure = "; Secure" if self.server.secure else ""
        return f"newspaper_session={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={age}{secure}"

    def admin_cookie_name(self):
        return "__Host-dopustim_admin" if self.server.secure else "dopustim_admin"

    def end_admin_session(self, db):
        token = self.session_token(self.admin_cookie_name())
        if token:
            db.execute("DELETE FROM admin_sessions WHERE token=?", (token,))

    def account_identity(self, address):
        identity = {"email": address}
        if address and self.server.admin_keys and address == self.server.admin_email:
            identity["adminEntry"] = ADMIN_ENTRY
        return identity

    def account(self, db, required=False):
        row = db.execute("SELECT email FROM sessions WHERE token=? AND expires>?",
                         (self.session_token(), int(time.time()))).fetchone()
        if row and self.server.preview_host and not self.server.private_access(row["email"]):
            row = None  # An already authenticated tester may have since been removed.
        if required and not row:
            raise RequestError(401, "login")
        return row["email"] if row else None

    def require_customer(self):
        with closing(self.server.connect()) as db:
            return self.account(db, required=True)

    def materials_receipt(self, terms, materials):
        mode = self.server.payments.mode if self.server.payments else (
            "creative" if self.server.creative_preview else "demo" if self.server.demo else "private")
        return self.server.proof("materials", ":".join((mode, terms, materials, self.session_token())))

    def declaration(self, db, subject, terms, materials):
        return db.execute(
            "SELECT id FROM legal_events WHERE subject=? AND action='materials' AND version=? AND receipt=? LIMIT 1",
            (subject, materials, self.materials_receipt(terms, materials))).fetchone()

    def require_declaration(self, db, address):
        state = self.legal_state(db, address)
        if not state["accepted"]:
            raise RequestError(403, "terms_required")
        if not state["confirmed"]:
            raise RequestError(403, "materials_required")
        return state

    def bind_declaration(self, db, address, product, identifier):
        # Same transaction as order creation. A retry never replaces the original proof.
        state = self.require_declaration(db, address)
        event = self.declaration(db, state["scope"], state["terms"], state["materials"])
        db.execute("INSERT INTO order_declarations VALUES (?,?,?,?)",
                   (state["scope"], product, identifier, event["id"]))

    def legal_state(self, db, address):
        subject = self.server.proof("legal", address)
        pages = self.server.legal_pages
        terms = sha256(pages["/terms"]).hexdigest()
        drafts = sha256(pages["/account-consent"]).hexdigest()
        materials = sha256(pages["/consent"]).hexdigest()
        confirmed = self.declaration(db, subject, terms, materials)
        accepted = db.execute(
            "SELECT 1 FROM legal_events WHERE subject=? AND action='terms' AND version=? LIMIT 1",
            (subject, terms)).fetchone()
        last = db.execute(
            "SELECT * FROM legal_events WHERE subject=? AND action IN ('allow','withdraw') ORDER BY id DESC LIMIT 1",
            (subject,)).fetchone()
        remaining = last["recorded"] + DRAFT_LIFETIME if last and last["action"] == "allow" else 0
        active = last if remaining > time.time() else None
        return {"scope": subject, "intake": self.server.questionnaires_enabled,
                "terms": terms, "accepted": bool(accepted), "drafts": drafts,
                "materials": materials, "confirmed": bool(confirmed),
                "receipt": active["receipt"] if active and active["version"] == drafts else None,
                "expires": remaining if active else 0}

    def legal_choice(self, db):
        account = self.account(db, required=True)
        request = self.body(1024)
        action = request.get("action")
        fields = {"action", "scope", "version"}
        if action == "materials":
            fields.update(("terms", "acceptTerms", "confirmRights"))
            if request.get("acceptTerms") is not True or request.get("confirmRights") is not True:
                raise RequestError(400, "legal_choice")
        if action not in ("terms", "materials", "allow", "withdraw") or set(request) != fields:
            raise RequestError(400, "legal_choice")
        now = int(time.time())
        with db:
            db.execute("BEGIN IMMEDIATE")
            state = self.legal_state(db, account)
            if request["scope"] != state["scope"]:
                raise RequestError(409, "account_changed")
            path = {"terms": "/terms", "materials": "/consent"}.get(action, "/account-consent")
            version = state[action if action in ("terms", "materials") else "drafts"]
            if action != "withdraw":
                if not state["intake"] and not (action == "terms" and self.server.public_registration):
                    raise RequestError(403, "intake_closed")
                if request["version"] != version or (action == "materials" and request["terms"] != state["terms"]):
                    raise RequestError(409, "legal_version")
            # No choice stores email, IP, cookie, device fingerprint or questionnaire.
            # Repeated clicks cannot silently extend the authorisation.
            if action == "materials" and not state["confirmed"]:
                # Pair the two positive actions without storing credentials or the draft preference.
                for kind, url in (("terms", "/terms"), ("materials", "/consent")):
                    db.execute("INSERT OR IGNORE INTO legal_documents VALUES (?,?,?)",
                               (state[kind], url, self.server.legal_pages[url]))
                    db.execute("INSERT INTO legal_events(subject,action,version,recorded,receipt) VALUES (?,?,?,?,?)",
                               (state["scope"], kind, state[kind], now, self.materials_receipt(state["terms"], state["materials"])))
            elif ((action == "terms" and not state["accepted"]) or
                    (action == "allow" and not state["receipt"]) or
                    (action == "withdraw" and state["expires"])):
                if action == "allow" and db.execute(
                        "SELECT COUNT(*) FROM legal_events WHERE subject=? AND action='allow' AND recorded>?",
                        (state["scope"], now - 3600)).fetchone()[0] >= 20:
                    raise RequestError(429, "choices_rate")
                db.execute("INSERT OR IGNORE INTO legal_documents VALUES (?,?,?)",
                           (version, path, self.server.legal_pages[path]))
                db.execute("INSERT INTO legal_events(subject,action,version,recorded,receipt) VALUES (?,?,?,?,?)",
                           (state["scope"], action, version, now,
                            secrets.token_urlsafe(16) if action == "allow" else state["receipt"]))
            state = self.legal_state(db, account)
        self.send_json(state)

    def client_ip(self):
        peer = ip_address(self.client_address[0])
        if not self.server.demo and peer.is_loopback:
            # The loopback-only backend trusts the address overwritten by nginx.
            try:
                return str(ip_address(self.headers.get("X-Real-IP", "")))
            except ValueError:
                pass
        return str(peer)

    def can_sign_in(self, db, address):
        if self.server.preview_host:
            return self.server.private_access(address)
        # Preserve current customers and initial setup for the designated administrator.
        return (self.server.public_registration or self.server.synthetic_checkout or address == self.server.admin_email or
                db.execute("SELECT 1 FROM customers WHERE email=?", (address,)).fetchone() is not None)

    def reserve_login_mail(self, db, address, ip, now):
        total, logins, signups = mail_usage(db, now)
        if total >= MAIL_DAY or logins >= LOGIN_DAY:
            raise RequestError(429, "mail_capacity")
        client = self.server.proof("public-signup-ip", ip)
        # Report identical pressure for known and unknown recipients on this network.
        # Existing customers and the initial admin keep their access during signup bursts.
        wait = 0
        if self.server.public_registration:
            count, own = db.execute(
                """SELECT COUNT(*),COUNT(CASE WHEN client=? THEN 1 END)
                   FROM public_signup_sends WHERE sent>?""", (client, now - LOGIN_RATE_WINDOW),
            ).fetchone()
            if count >= SIGNUP_TOTAL or own >= SIGNUP_PER_IP:
                wait = 1
            if signups >= SIGNUP_DAY:
                wait = 24
        if not self.can_sign_in(db, address):
            return False, wait
        signup = (self.server.public_registration and address != self.server.admin_email and
                  not db.execute("SELECT 1 FROM customers WHERE email=?", (address,)).fetchone())
        if signup:
            if wait:
                return False, wait
            db.execute("INSERT INTO public_signup_sends VALUES (?,?)", (client, now))
        db.execute("INSERT INTO mail_budget VALUES (?,?)", (now, "signup" if signup else "login"))
        return True, wait

    def request_login(self, db):
        request = self.body()
        address = email_address(request.get("email"))
        return_path = "/newspaper"
        destination = request.get("returnTo")
        if destination == "account":
            return_path = "/account"
        elif destination == "book":
            return_path = "/book"
            query = {}
            if "volume" in request:
                query["volume"] = book_volume(request["volume"])
            identifier = request.get("order")
            if isinstance(identifier, str) and ORDER_ID.fullmatch(identifier):
                query["order"] = identifier
            if query:
                return_path += "?" + urlencode(query)
        elif destination == "newspaper":
            identifier = request.get("order")
            if isinstance(identifier, str) and ORDER_ID.fullmatch(identifier):
                return_path += "?" + urlencode({"order": identifier})
            elif request.get("edition") in THEMES:
                return_path += "?" + urlencode({"edition": request["edition"]})
        if self.server.synthetic_checkout and not address.endswith(".test"):
            raise RequestError(400, "demo_email")
        now = int(time.time())
        ip = self.client_ip()
        challenge = secrets.token_urlsafe(16)
        code = f"{secrets.randbelow(100_000_000):08d}"
        link_token = secrets.token_urlsafe(32)
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM sends WHERE sent<=?", (now - LOGIN_RATE_WINDOW,))
            db.execute("DELETE FROM challenges WHERE expires<=?", (now,))
            # Equal rate limits and public response for known and unknown recipients.
            # Read legacy clear-text rate rows until their one-hour window expires.
            rate_id = self.server.proof("rate", address)
            times = db.execute("SELECT MAX(sent),COUNT(*) FROM sends WHERE email IN (?,?)",
                               (rate_id, address)).fetchone()
            # Bridge old rows for the rest of the one-hour window.
            ip_key = self.server.proof("login-ip", ip)
            ip_count = db.execute("SELECT COUNT(*) FROM sends WHERE ip IN (?,?)", (ip_key, ip)).fetchone()[0]
            if times[0] and now-times[0]<30:
                raise RequestError(429, "login_cooldown")
            if times[1]>=5 or ip_count>=100:
                raise RequestError(429, "rate")
            db.execute("INSERT INTO sends VALUES (?,?,?)", (rate_id, ip_key, now))
            eligible, wait = self.reserve_login_mail(db, address, ip, now)
            if eligible:
                db.execute("INSERT INTO challenges (id,email,code,link,expires) VALUES (?,?,?,?,?)",
                           (challenge, address, self.server.proof(challenge, code), digest(link_token), now+LOGIN_AGE))
        if eligible:
            link = f"{self.server.origin}{return_path}#/login/{challenge}/{link_token}"
            if self.server.synthetic_checkout:
                self.server.send_login(address, code, link)
            else:
                # A synchronous SMTP wait or SMTP-specific error would expose account membership.
                self.server.login_workers.submit(self.server.deliver_login, address, code, link, challenge)
        self.send_json({"challenge": challenge, **({"signupWait": wait} if wait else {})})

    def verify_login(self, db):
        data = self.body()
        challenge, code, link = (data.get(key) for key in ("challenge", "code", "link"))
        is_code = isinstance(code, str) and re.fullmatch(r"[0-9]{8}", code)
        is_link = isinstance(link, str) and TOKEN.fullmatch(link)
        if not isinstance(challenge, str) or not KEY.fullmatch(challenge) or bool(is_code)==bool(is_link):
            raise RequestError(400, "proof")
        now = int(time.time())
        token = secrets.token_urlsafe(32)
        address = None
        with db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM challenges WHERE id=? AND expires>?", (challenge, now)).fetchone()
            if row and row["attempts"] < 5 and self.can_sign_in(db, row["email"]):
                actual = self.server.proof(challenge, code) if is_code else digest(link)
                if hmac.compare_digest(actual, row["code" if is_code else "link"]):
                    address = row["email"]
                    db.execute("DELETE FROM challenges WHERE email=?", (address,))
                    db.execute("INSERT OR IGNORE INTO customers VALUES (?,?)", (address, now))
                    # Never carry a privileged session over to a different account.
                    self.end_admin_session(db)
                    db.execute("DELETE FROM sessions WHERE token=? OR expires<=?", (self.session_token(), now))
                    db.execute("INSERT INTO sessions VALUES (?,?,?)", (digest(token), address, now+SESSION_AGE))
                else:
                    db.execute("UPDATE challenges SET attempts=attempts+1 WHERE id=?", (challenge,))
        if not address:
            raise RequestError(400, "proof")
        self.send_json(self.account_identity(address), cookie=self.session_cookie(token, SESSION_AGE))

    def demo_mail(self):
        messages = []
        for path in self.server.inbox.glob("*.json"):
            message = json.loads(path.read_text(encoding="utf-8"))
            if time.time() - message["sent"] < LOGIN_AGE:
                messages.append(message)
        rows = "".join(
            f'<li>{escape(m["email"])} · код <strong>{escape(m["code"])}</strong>'
            + (f' · <a href="{escape(m["link"], quote=True)}">Войти по ссылке</a>' if m["link"] else ' · Управление заказами')
            + '</li>'
            for m in sorted(messages, key=lambda item: item["sent"], reverse=True)
        )
        page = ('<!doctype html><html lang=ru><meta charset=utf-8><meta name=viewport content="width=device-width">'
                '<title>Тестовая почта</title><style>body{font:17px system-ui;margin:5vw;line-height:1.7}</style>'
                '<h1>Тестовая почта</h1><p>Скопируйте код в форму входа или откройте ссылку.</p>'
                '<p><a href="/demo-mail">Обновить</a></p><ul>' + (rows or '<li>Писем пока нет.</li>') + '</ul>')
        self.reply(200, page.encode(), "text/html; charset=utf-8")

    @contextmanager
    def upload_slot(self):
        if not self.server.upload_slots.acquire(blocking=False):
            raise RequestError(503, "upload_busy")
        try:
            yield
        finally:
            self.server.upload_slots.release()

    def reserve_order_space(self, db, owner, size, pending=0, *, replacing=None, book_pdf_for=None):
        # Called inside a write transaction so parallel saves cannot bypass the limits.
        used_orders = db.execute(
            """SELECT (SELECT COUNT(*) FROM orders WHERE email=? AND id IS NOT ?) +
                      (SELECT COUNT(*) FROM book_briefs WHERE email=? AND id IS NOT ?)""",
            (owner, replacing, owner, book_pdf_for),
        ).fetchone()[0]
        if used_orders + pending >= CUSTOMER_ORDER_LIMIT:
            raise RequestError(409, "order_limit")
        def bytes_in(column):
            return f"octet_length({column})" if sqlite3.sqlite_version_info >= (3, 43) else f"length(CAST({column} AS BLOB))"

        used_bytes = db.execute(
            f"""SELECT COALESCE((SELECT SUM({bytes_in("content")}) FROM orders WHERE email=? AND id IS NOT ?),0) +
                       COALESCE((SELECT SUM({bytes_in("answers")}) FROM book_briefs WHERE email=?),0) +
                       COALESCE((SELECT SUM(length(content)) FROM book_sources WHERE email=?),0) +
                       COALESCE((SELECT SUM(length(pdf)) FROM book_fulfillment
                                 WHERE email=? AND id IS NOT ?),0)""",
            (owner, replacing, owner, owner, owner, book_pdf_for),
        ).fetchone()[0]
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='book_gift_pages'").fetchone():
            used_bytes += db.execute("""SELECT COALESCE(SUM(length(jpeg)),0) FROM book_gift_pages
                                       WHERE email=? AND id IS NOT ?""", (owner, book_pdf_for)).fetchone()[0]
        if used_bytes + size > CUSTOMER_STORAGE_LIMIT:
            raise RequestError(409, "order_storage_limit")
        if shutil.disk_usage(self.server.database.parent).free < FREE_STORAGE_RESERVE + 2 * size:
            raise RequestError(503, "order_storage_full")

    def product_requests(self, method, path, db):
        cancel = path == "/api/requests/cancel"
        if not self.server.public_site or (cancel and method != "POST"):
            raise RequestError(404, "missing")
        owner = self.account(db, required=True)
        now = int(time.time())
        if method == "POST":
            if not cancel:
                raise RequestError(403, "requests_closed")
            body = self.body(256)
            product = body.get("product")
            if set(body) != {"product"} or not isinstance(product, str) or product not in REQUEST_PRODUCTS:
                raise RequestError(400, "request_product")
            with db:
                db.execute("BEGIN IMMEDIATE")
                self.server.remove_requests(db, now, email=owner, product=product, cancel=True)
        rows = db.execute(
            """SELECT product,created FROM product_requests WHERE email=? AND created>?
               ORDER BY created DESC,product DESC""", (owner, now - REQUEST_LIFETIME),
        )
        self.send_json({"requests": [dict(row) for row in rows]})

    def admin_product_requests(self, db):
        if not self.server.public_site:
            raise RequestError(404, "missing")
        body = self.body(256)
        page = body.get("page")
        if set(body) != {"page"} or type(page) is not int or not 0 <= page <= 2147483647 // ADMIN_PAGE_SIZE:
            raise RequestError(400, "admin_query")
        rows = db.execute(
            """SELECT email,product,created FROM product_requests WHERE created>?
               ORDER BY created DESC,email DESC,product DESC LIMIT ? OFFSET ?""",
            (int(time.time()) - REQUEST_LIFETIME, ADMIN_PAGE_SIZE + 1, page * ADMIN_PAGE_SIZE),
        ).fetchall()
        self.send_json({"requests": [dict(row) for row in rows[:ADMIN_PAGE_SIZE]],
                        "page": page, "hasMore": len(rows) > ADMIN_PAGE_SIZE})

    def submit_book(self, db, owner):
        with self.upload_slot():
            body = self.body(64 * 1024 + BOOK_SOURCE_COUNT * 4 * ((BOOK_SOURCE_LIMIT + 2) // 3))
            if body.keys() - {"owner", "id", "answers", "files"}:
                raise RequestError(400, "book_answers")
            if body.get("owner") != owner:
                raise RequestError(409, "account_changed")
            identifier, answers = validate_book_brief(body)
            files = book_source_files(body.get("files", []))
            scan_book_sources(self.server.clamd_socket, files)
            content = json.dumps(answers, ensure_ascii=False)
            with db:
                db.execute("BEGIN IMMEDIATE")
                record = book_order_record(db, owner, identifier)
                if record is None:
                    self.reserve_order_space(db, owner, len(content.encode()) + sum(len(file[2]) for file in files))
                    created = int(time.time())
                    self.bind_declaration(db, owner, "book", identifier)
                    db.execute("INSERT INTO book_briefs(email,id,hero,created,answers) VALUES (?,?,?,?,?)",
                               (owner, identifier, book_hero(answers), created, content))
                    db.executemany("INSERT INTO book_sources VALUES (?,?,?,?,?,?)",
                                   ((owner, identifier, position, *file) for position, file in enumerate(files)))
                else:
                    created = record["created"]
                    existing = db.execute("SELECT name,mime,content FROM book_sources WHERE email=? AND id=? ORDER BY position",
                                          (owner, identifier)).fetchall()
                    # Old briefs predate some optional fields. Missing values are blank.
                    stored = {**dict.fromkeys(BOOK_LIMITS, ""), **record["answers"]}
                    if stored != answers or [tuple(row) for row in existing] != files:
                        raise RequestError(409, "book_conflict")
        self.send_json({"id": identifier, "created": created})

    def submit_newspaper(self, db, owner):
        with self.upload_slot():
            body = self.body(ORDER_LIMIT)
            if body.keys() - {"owner", "id", "title", "theme", "pages", "pdf", "video", "videos", "crossword"}:
                raise RequestError(400, "order")
            if body.get("owner") != owner:
                raise RequestError(409, "account_changed")
            identifier, title, theme, content = validate_snapshot(body)
            with db:
                db.execute("BEGIN IMMEDIATE")
                existing = db.execute("SELECT title,theme,content FROM orders WHERE email=? AND id=?",
                                      (owner, identifier)).fetchone()
                now = int(time.time())
                if existing is None:
                    self.reserve_order_space(db, owner, len(content.encode()))
                    self.bind_declaration(db, owner, "newspaper", identifier)
                    db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)",
                               (owner, identifier, title, theme, now, content))
                    db.execute("INSERT INTO newspaper_mail_delivery(email,id,state,updated) VALUES (?,?,'sending',?)",
                               (owner, identifier, now))
                    send = True
                else:
                    if tuple(existing) != (title, theme, content):
                        raise RequestError(409, "order_conflict")
                    send = db.execute("""UPDATE newspaper_mail_delivery SET state='sending',updated=?
                                         WHERE email=? AND id=? AND state='failed'""",
                                      (now, owner, identifier)).rowcount == 1
        if send:
            self.deliver_newspaper(db, owner, identifier)
        self.send_json({"id": identifier})

    def deliver_newspaper(self, db, owner, identifier):
        deliver_newspaper(self.server, db, owner, identifier)

    def book_briefs(self, method, path, db):
        owner = self.account(db, required=True)
        if path == "/api/book-briefs" and method == "GET":
            rows = db.execute(
                f"""SELECT {BOOK_ORDER_META} FROM {BOOK_ORDER_JOIN}
                    WHERE b.email=? AND NOT EXISTS (SELECT 1 FROM result_windows w
                      WHERE w.product='book' AND w.email=b.email AND w.id=b.id AND w.expires<=?)
                    {customer_result_filter(db, "book")}
                    ORDER BY b.created DESC,b.id DESC""",
                (BOOK_DEFAULT_VOLUME, owner, int(time.time())),
            )
            self.send_json({"briefs": [dict(row) for row in rows]})
        elif path == "/api/book-briefs" and method == "POST":
            self.submit_book(db, owner)
        elif method == "GET":
            identifier, _, action = path.removeprefix("/api/book-briefs/").partition("/")
            if not ORDER_ID.fullmatch(identifier) or action not in ("", "pdf"):
                raise RequestError(404, "missing")
            db.execute("BEGIN")
            record = book_order_record(db, owner, identifier, customer=True)
            if not record:
                raise RequestError(404, "book_missing")
            available = (record["status"] in BOOK_DELIVERABLE_STATUSES
                         and self.book_link_available(db, owner, identifier, legacy=True))
            if action == "pdf":
                if not available:
                    raise RequestError(404, "book_missing")
                self.reply_book_pdf(db, owner, identifier)
                return
            self.send_json({**record, "gift_url": record["gift_url"] if available else "",
                            "has_pdf": bool(record["has_pdf"] and available)})
        else:
            raise RequestError(404, "missing")

    def reply_book_file(self, content, mime, filename):
        self.reply(200, content, mime, headers=(
            ("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename, safe="")),
        ))

    def reply_book_pdf(self, db, email, identifier):
        if not result_valid(db, "book", email, identifier):
            raise RequestError(404, "book_missing")
        row = db.execute("SELECT pdf FROM book_fulfillment WHERE email=? AND id=?", (email, identifier)).fetchone()
        if not row or row["pdf"] is None:
            raise RequestError(404, "book_missing")
        self.reply_book_file(row["pdf"], "application/pdf", f"book-{identifier}.pdf")

    def admin_work_queue(self, db, body):
        """One admin-only index of briefs and issued products. Never select files or payment payloads."""
        query, page = body.get("query", ""), body.get("page", 0)
        scope, product = body.get("filter", "active"), body.get("product", "")
        if (body.keys() - {"query","page","filter","product"} or
                not isinstance(query, str) or len(query) > 254 or type(page) is not int or not 0 <= page <= 10000
                or scope not in ("active","urgent","all","done") or product not in ("","book","newspaper")):
            raise RequestError(400, "admin_query")
        db.create_function("casefold", 1, str.casefold, deterministic=True)
        stamp = int(time.time())
        params = dict(query=query.strip().casefold(), product=product, scope=scope,
                      horizon=stamp+86400, offset=page*12)
        # Match the customer account: newspapers are due exactly 24h after payment.
        # Books have five calendar days following the order, in Moscow time.
        sales = self.server.payments
        books, issued, papers = "", "", ""
        if sales:
            params.update(shop=sales.shop, mode=sales.mode)
            books = """WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.id=b.id AND s.email=b.email
                       AND (s.shop<>:shop OR s.mode<>:mode OR s.state NOT IN ('processing','delivered')))"""
            issued = """WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.id=o.id AND s.email=o.email
                        AND (s.shop<>:shop OR s.mode<>:mode OR s.state<>'delivered'))"""
            papers = """UNION ALL
                SELECT 'newspaper',s.id,s.email,'Газета','',s.paid,'processing',s.paid+86400
                FROM sales s WHERE s.product='newspaper' AND s.state='processing'
                    AND s.shop=:shop AND s.mode=:mode AND s.payload IS NOT NULL AND s.refund_started IS NULL"""
        statement = f"""WITH work(product,id,email,title,theme,created,status,deadline) AS (
            SELECT 'book',b.id,b.email,b.hero,'',b.created,COALESCE(f.status,'new'),
                   CASE WHEN COALESCE(f.status,'new') IN ('new','in_progress')
                        THEN ((b.created+10800)/86400+6)*86400-10801 END
            FROM {BOOK_ORDER_JOIN} {books}
            UNION ALL
            SELECT 'newspaper',o.id,o.email,o.title,o.theme,o.created,'saved',NULL FROM orders o {issued}
            {papers}
        ), matched AS (
            SELECT * FROM work WHERE (:product='' OR product=:product)
                AND (:query='' OR instr(email,:query)>0 OR instr(id,:query)>0 OR instr(casefold(title),:query)>0)
        ) """
        db.execute("BEGIN")
        counts = dict(db.execute(statement+"""
            SELECT COUNT(*) AS 'all', COUNT(deadline) AS active, COUNT(*)-COUNT(deadline) AS done,
                   COUNT(CASE WHEN deadline<=:horizon THEN 1 END) AS urgent FROM matched""",params).fetchone())
        rows = db.execute(statement+"""
            SELECT * FROM matched WHERE :scope='all' OR (:scope='active' AND deadline IS NOT NULL)
                OR (:scope='urgent' AND deadline<=:horizon) OR (:scope='done' AND deadline IS NULL)
            ORDER BY deadline IS NULL,deadline,created DESC,email,id LIMIT 12 OFFSET :offset""",params).fetchall()
        db.commit()
        items = [dict(row,overdue=row["deadline"] is not None and row["deadline"]<stamp) for row in rows[:12]]
        self.send_json({"items":items, "more":counts[scope]>params["offset"]+len(items), "counts":counts})

    def admin_statistics(self, db, body):
        dates = (body.get("from", ""), body.get("to", ""))
        if any(not isinstance(value, str) or (value and not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value))
               for value in dates):
            raise RequestError(400, "admin_period")
        zone = ZoneInfo("Europe/Moscow")
        try:
            first, last = (date.fromisoformat(value) if value else None for value in dates)
            if first and last and first > last:
                raise ValueError
            start = int(datetime.combine(first, wall_time.min, zone).timestamp()) if first else -2**63
            end = int(datetime.combine(last + timedelta(days=1), wall_time.min, zone).timestamp()) if last else 2**63 - 1
        except (ValueError, OverflowError, OSError):
            raise RequestError(400, "admin_period") from None

        rows = db.execute(f"""SELECT 'newspapers' AS product,'saved' AS status,COUNT(*) AS count
                              FROM orders WHERE created>=?1 AND created<?2
                              UNION ALL
                              SELECT 'books',COALESCE(f.status,'new'),COUNT(*)
                              FROM {BOOK_ORDER_JOIN} WHERE b.created>=?1 AND b.created<?2
                              GROUP BY COALESCE(f.status,'new')""", (start, end))
        counts = {"newspapers": {"saved": 0}, "books": dict.fromkeys(BOOK_STATUSES, 0)}
        for row in rows:
            counts[row["product"]][row["status"]] = row["count"]
        if self.server.payments:
            sales = self.server.payments
            counts["newspapers"]["processing"] = db.execute(
                """SELECT count(*) FROM sales WHERE shop=? AND mode=? AND product='newspaper'
                   AND state='processing' AND paid>=? AND paid<?""", (sales.shop,sales.mode,start,end)
            ).fetchone()[0]
        self.send_json(counts)

    def admin_book_dashboard(self, db, body):
        query, status, offset = body.get("query", ""), body.get("status", ""), body.get("offset", 0)
        if (not isinstance(query, str) or len(query) > 254 or not isinstance(status, str)
                or (status and status not in BOOK_STATUSES) or type(offset) is not int or not 0 <= offset <= 2147483647):
            raise RequestError(400, "admin_query")
        query = query.strip().casefold()
        db.create_function("casefold", 1, str.casefold, deterministic=True)
        db.execute("BEGIN")
        rows = db.execute(f"""SELECT {BOOK_ORDER_META} FROM {BOOK_ORDER_JOIN}
                              WHERE instr(casefold(b.email || ' ' || b.hero || ' ' || b.id), ?) > 0
                                AND (?='' OR COALESCE(f.status,'new')=?)
                              ORDER BY b.created DESC,b.email,b.id LIMIT ? OFFSET ?""",
                          (BOOK_DEFAULT_VOLUME, query, status, status, ADMIN_PAGE_SIZE + 1, offset)).fetchall()
        totals = dict.fromkeys(BOOK_STATUSES, 0)
        totals.update(dict(db.execute(f"""SELECT COALESCE(f.status,'new'),COUNT(*) FROM {BOOK_ORDER_JOIN}
                                         GROUP BY COALESCE(f.status,'new')""")))
        db.commit()
        self.send_json({"orders": [{**dict(row), "volume": BOOK_VOLUMES[book_volume(row["volume"])][0]}
                                   for row in rows[:ADMIN_PAGE_SIZE]],
                        "totals": totals, "more": len(rows) > ADMIN_PAGE_SIZE, "pageSize": ADMIN_PAGE_SIZE})

    def manual_book_link(self):
        return self.server.demo and (not self.server.payments or self.server.payments.mode == "local")

    def private_book_fixture(self, owner):
        # The original private demo can have an admin-approved book without
        # a merchant. Never treat paid, public or forms-only orders this way.
        s = self.server
        return (not s.payments and not s.public_site and not s.form_preview
                and (s.synthetic_checkout or (s.preview_host and s.client_access and s.private_access(owner))))

    def book_reader_upload(self):
        # The editor streams a length-prefixed JSON manifest, then the original
        # and page rasters. Avoid a 4/3 expansion and several full base64 copies.
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal() or len(length) > 9 or not 4 < int(length) <= BOOK_PDF_LIMIT + BOOK_PAGES_LIMIT + 8196:
            raise RequestError(413, "book_pages")
        size = int.from_bytes(self.rfile.read(4), "big")
        if not 0 < size <= min(8192, int(length)-4):
            raise RequestError(400, "book_pages")
        try:
            manifest = json.loads(self.rfile.read(size))
        except (ValueError, UnicodeError, RecursionError):
            raise RequestError(400, "book_pages") from None
        if not isinstance(manifest, dict) or set(manifest) != {"email","id","version","status","original","sizes"}:
            raise RequestError(400, "book_pages")
        pdf_size, sizes = manifest.pop("original"), manifest.pop("sizes")
        if (type(pdf_size) is not int or not 0 < pdf_size <= BOOK_PDF_LIMIT
                or not isinstance(sizes, list) or not 1 <= len(sizes) <= BOOK_PAGE_COUNT
                or not all(type(n) is int and 0 < n <= 2*1024*1024 for n in sizes)
                or sum(sizes) > BOOK_PAGES_LIMIT or 4 + size + pdf_size + sum(sizes) != int(length)):
            raise RequestError(400, "book_pages")
        pdf = self.rfile.read(pdf_size)
        if len(pdf) != pdf_size or not re.match(rb"%PDF-[12]\.\d", pdf) or not pdf.rstrip().endswith(b"%%EOF"):
            raise RequestError(400, "book_pdf")
        return manifest, pdf, self.book_page_images(sizes)

    def book_page_images(self, sizes):
        pages = []
        for n in sizes:
            jpeg = self.rfile.read(n)
            # Canvas exports bounded, eight-bit JPEGs, including rotated/landscape pages.
            frame = re.search(rb"\xff[\xc0\xc1\xc2]..\x08(..)(..)", jpeg[:65536], re.S)
            if (len(jpeg) != n or not jpeg.startswith(b"\xff\xd8\xff") or not jpeg.endswith(b"\xff\xd9")
                    or not frame or not all(0 < int.from_bytes(d, "big") <= 1801 for d in frame.groups())
                    or b"\xff\xda" not in jpeg):
                raise RequestError(400, "book_pages")
            pages.append(jpeg)
        return pages

    def preview_packet(self, limit):
        length = self.headers.get("Content-Length", "")
        if (self.headers.get_content_type() != "application/octet-stream" or not length.isdecimal()
                or len(length) > 9 or not 4 < int(length) <= limit + 8196):
            raise RequestError(413, "book_pages")
        size = int.from_bytes(self.rfile.read(4), "big")
        if not 0 < size <= min(8192, int(length)-4):
            raise RequestError(400, "book_pages")
        try:
            meta = json.loads(self.rfile.read(size).decode("utf-8"))
        except (ValueError, UnicodeError, RecursionError):
            raise RequestError(400, "book_pages") from None
        if not isinstance(meta, dict):
            raise RequestError(400, "book_pages")
        return meta, int(length) - size - 4

    def preview_clip(self, size):
        if not size:
            return b""
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise RequestError(400, "preview_movie")
        validate_preview_movie(raw)
        scan_book_sources(self.server.clamd_socket, [("letter.mp4", "video/mp4", raw)])
        return raw

    def edit_letter(self):
        if self.headers.get_content_type() == "application/json":
            meta, length = self.body(), 0
        else:
            meta, length = self.preview_packet(PREVIEW_MOVIE_LIMIT)
        if (set(meta) != {"id","version","recipient","video"}
                or not isinstance(meta["id"], str) or not KEY.fullmatch(meta["id"])
                or type(meta["version"]) is not int or meta["video"] not in ("keep","replace","remove")
                or (meta["video"] == "replace") != bool(length) or length > PREVIEW_MOVIE_LIMIT):
            raise RequestError(400, "book_letter")
        value = meta["recipient"]
        if not isinstance(value, str) or len(value) > 80:
            raise RequestError(400, "book_name")
        name = " ".join(value.split())
        if name and (not name[0].isalpha() or not name[-1].isalpha()
                     or any(not c.isalpha() and c not in " -'’" for c in name)):
            raise RequestError(400, "book_name")
        if not self.server.preview_file.is_file():
            raise RequestError(409, "preview_stale")
        film = None if meta["video"]=="keep" else self.preview_clip(length)
        with closing(self.server.preview_db(create=True)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM preview WHERE id=? AND expires>?",
                             (meta["id"],int(time.time()))).fetchone()
            if not row:
                raise RequestError(409, "preview_stale")
            info = preview_letter(db)
            if info["version"] != meta["version"]:
                raise RequestError(409, "preview_stale")
            if length and shutil.disk_usage(self.server.preview_file.parent).free < FREE_STORAGE_RESERVE + length*2:
                raise RequestError(507, "storage")
            return row, save_preview_letter(db, info, name, film)

    def serve_preview_movie(self, handle):
        # The URL holds only an identifier. A separate path-scoped HttpOnly ticket
        # is issued to a reader that supplied the valid fragment in a same-origin POST.
        if (not KEY.fullmatch(handle) or not self.server.preview_file.is_file()
                or self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none")):
            raise RequestError(404, "missing")
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            raise RequestError(404, "missing") from None
        ticket = cookies.get(MOVIE_COOKIE)
        if (not ticket or not re.fullmatch(r"[a-f0-9]{64}", ticket.value)
                or not hmac.compare_digest(self.server.proof("preview-movie", handle), ticket.value)):
            raise RequestError(404, "missing")
        with closing(self.server.preview_db()) as db:
            row = db.execute("""SELECT size FROM letter JOIN preview USING(slot)
                                WHERE movie=? AND expires>?""", (handle, int(time.time()))).fetchone()
            if not row:
                raise RequestError(404, "missing")
            length = row["size"]
            wanted = self.headers.get("Range")
            bounds = movie_range(wanted, length)
            headers = (("Accept-Ranges", "bytes"), ("Cross-Origin-Resource-Policy", "same-origin"),
                       ("X-Robots-Tag", "noindex, noarchive"), ("Content-Security-Policy", "default-src 'none'; sandbox"))
            if not bounds:
                self.reply(416,b"","video/mp4",headers=headers+(("Content-Range",f"bytes */{length}"),))
                return
            start, end = bounds
            if wanted:
                headers += (("Content-Range", f"bytes {start}-{end}/{length}"),)
            self.reply(206 if wanted else 200, b"", "video/mp4", headers=headers,
                       head_length=end-start+1, cache_control="private, no-store")
            if self.command=="HEAD":
                return
            # Never keep a database lock across a slow client write. Revocation,
            # replacement and expiry also stop a stream that is already underway.
            while start <= end:
                index, offset = divmod(start, MOVIE_PART)
                part = db.execute("""SELECT content FROM movie_parts JOIN letter USING(slot) JOIN preview USING(slot)
                                     WHERE position=? AND movie=? AND expires>?""",
                                  (index, handle, int(time.time()))).fetchone()
                if not part:
                    self.close_connection = True
                    return
                chunk = memoryview(part[0])[offset:offset+end-start+1]
                if not chunk:
                    self.close_connection = True
                    return
                self.wfile.write(chunk)
                start += len(chunk)

    def preview_upload(self):
        # The PDF stays on the owner's device. Only rendered pages, optional
        # reading text and the selected short clip go to the preview database.
        meta, length = self.preview_packet(BOOK_PAGES_LIMIT + PREVIEW_TEXT_LIMIT + PREVIEW_MOVIE_LIMIT)
        clip_size = meta.pop("movieBytes", 0)
        if type(clip_size) is not int or not 0 <= clip_size <= PREVIEW_MOVIE_LIMIT:
            raise RequestError(400, "preview_movie")
        if set(meta) != {"volume", "previous", "sizes", "textBytes"}:
            raise RequestError(400, "book_pages")
        volume, previous, sizes, length_text = (meta[k] for k in ("volume", "previous", "sizes", "textBytes"))
        if (not isinstance(volume, str) or volume not in BOOK_VOLUMES
                or not isinstance(previous, str) or (previous and not KEY.fullmatch(previous))
                or not isinstance(sizes, list) or not 1 <= len(sizes) <= BOOK_PAGE_COUNT
                or not all(type(n) is int and 0 < n <= 2*1024*1024 for n in sizes)
                or type(length_text) is not int or not 0 <= length_text <= PREVIEW_TEXT_LIMIT
                or sum(sizes) > BOOK_PAGES_LIMIT or sum(sizes) + length_text + clip_size != length):
            raise RequestError(400, "book_pages")
        images = self.book_page_images(sizes)
        texts = [""] * len(images)
        if length_text:
            try:
                raw = self.rfile.read(length_text)
                texts = json.loads(raw.decode("utf-8"))
                if (len(raw) != length_text or not isinstance(texts, list) or len(texts) != len(images)
                        or any(not isinstance(s, str) or "\0" in s or len(s.encode()) > 32768 for s in texts)):
                    raise ValueError
            except (ValueError, UnicodeError, RecursionError):
                raise RequestError(400, "book_pages") from None
        film = self.preview_clip(clip_size)
        with closing(self.server.preview_db(create=True)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            now = int(time.time())
            old = db.execute("SELECT id FROM preview WHERE expires>?", (now,)).fetchone()
            # A second tab with an outdated version cannot replace a newer test.
            if old and old["id"] != previous:
                raise RequestError(409, "preview_stale")
            if shutil.disk_usage(self.server.preview_file.parent).free < FREE_STORAGE_RESERVE + 2 * int(length):
                raise RequestError(507, "storage")
            db.execute("DELETE FROM preview")
            db.execute("INSERT INTO preview VALUES (1,?,?,?,?,?)",
                       (secrets.token_urlsafe(16), volume, now + PREVIEW_LIFETIME, len(images),
                        sum(bool(s.strip()) for s in texts)))
            db.executemany("INSERT INTO page(position,jpeg,prose,heading) VALUES(?,?,?,?)",
                           ((i, jpeg, s if s.strip() else None, chapter_heading(s))
                            for i, (jpeg, s) in enumerate(zip(images, texts), 1)))
            info = preview_letter(db)
            row = db.execute("SELECT * FROM preview").fetchone()
            return row, save_preview_letter(db, info, info["recipient"], film)

    def admin_preview(self, edit=False):
        row = None
        if edit or self.headers.get_content_type() == "application/octet-stream":
            with self.upload_slot():
                row, info = self.edit_letter() if edit else self.preview_upload()
        else:
            body = self.body()
            remove = set(body) == {"remove"} and isinstance(body["remove"], str) and KEY.fullmatch(body["remove"])
            if not remove and body != {"action": "status"}:
                raise RequestError(400, "admin_query")
            if self.server.preview_file.is_file():
                with closing(self.server.preview_db()) as db, db:
                    db.execute("BEGIN IMMEDIATE" if remove else "BEGIN")
                    if remove and not db.execute("DELETE FROM preview WHERE id=?", (body["remove"],)).rowcount:
                        raise RequestError(409, "preview_stale")
                    row = db.execute("SELECT * FROM preview WHERE expires>?", (int(time.time()),)).fetchone()
                    if row:
                        info = preview_letter(db)
        active = None
        if row:
            token = self.server.preview_token(row["id"])
            active = dict(id=row["id"], volume=row["volume"], pages=row["pages"], readable=row["readable"],
                          expires=row["expires"], remaining=max(0, row["expires"] - int(time.time())),
                          letter=dict(recipient=info["recipient"], suggested=info["suggested"],
                                      greeting=letter_greeting(info["recipient"]), version=info["version"],
                                      size=info["size"]),
                          url=f"{self.server.origin}/book-preview#{token}")
        self.send_json({"active": active, "volumes": [
            dict(key=k, title=v[0], cover=library_covers()[k]) for k, v in BOOK_VOLUMES.items()
        ]})

    def read_preview(self):
        if self.headers.get("Origin") != self.server.origin:
            raise RequestError(403, "origin")
        body = self.body()
        token = body.get("token")
        if not isinstance(token, str) or not TOKEN.fullmatch(token) or not self.server.preview_file.is_file():
            raise RequestError(404, "missing")
        cookie = None
        # No fallback to a paid gift. Each request authorizes its own short read transaction.
        with closing(self.server.preview_db()) as db:
            db.execute("BEGIN")
            row = db.execute("SELECT * FROM preview WHERE expires>?", (int(time.time()),)).fetchone()
            if not row or not hmac.compare_digest(token, self.server.preview_token(row["id"])):
                raise RequestError(404, "missing")
            if set(body) == {"token", "view"} and body["view"] == "shelf":
                volume = row["volume"]
                index = db.execute("SELECT position,heading FROM page WHERE prose IS NOT NULL ORDER BY position").fetchall()
                result = dict(count=row["pages"], revision=1, title=BOOK_VOLUMES[volume][0],
                              volume=list(BOOK_VOLUMES).index(volume)+1, cover=library_covers()[volume],
                              textPages=[p for p, _ in index], chapters=[[p, h] for p, h in index if h],
                              remaining=row["expires"] - int(time.time()))
                info = preview_letter(db)
                result["letter"] = dict(greeting=letter_greeting(info["recipient"]), movie=info["movie"])
                if info["movie"]:
                    ticket = self.server.proof("preview-movie", info["movie"])
                    cookie = (f"{MOVIE_COOKIE}={ticket}; Path={MOVIE_PATH}; HttpOnly; SameSite=Strict; "
                              f"Max-Age={max(0,result['remaining'])}" + ("; Secure" if self.server.secure else ""))
            elif type(body.get("revision")) is not int or body["revision"] != 1:
                raise RequestError(400, "book_pages")
            elif set(body) == {"token","revision","search"} and isinstance(body["search"], str):
                result = {"matches": preview_matches(db, body["search"])}
            else:
                pos = body.get("page")
                if type(pos) is not int or not 1 <= pos <= row["pages"]:
                    raise RequestError(400, "book_pages")
                if set(body) == {"token","page","revision","view"} and body["view"] == "text":
                    text = db.execute("SELECT prose,heading FROM page WHERE position=? AND prose IS NOT NULL",
                                      (pos,)).fetchone()
                    if not text:
                        raise RequestError(404, "missing")
                    result = dict(text)
                elif set(body) == {"token","page","revision"}:
                    result = db.execute("SELECT jpeg FROM page WHERE position=?", (pos,)).fetchone()[0]
                else:
                    raise RequestError(400, "book_pages")
        if isinstance(result, bytes):
            self.reply(200, result, "image/jpeg", headers=(("X-Robots-Tag", "noindex, noarchive"),))
        else:
            self.send_json(result, cookie=cookie)

    def change_book_link(self, db, email, identifier, body):
        action, version = body.get("action"), body.get("version")
        if (set(body) != {"email","id","action","version","confirm"} or body["confirm"] is not True
                or action not in ("revoke", "renew") or type(version) is not int):
            raise RequestError(400, "admin_query")
        with db:
            db.execute("BEGIN IMMEDIATE")
            record = self.admin_book_record(db, email, identifier)
            if version != record["version"]:
                raise RequestError(409, "book_stale")
            if record["mail"] and record["mail"]["state"] == "sending":
                raise RequestError(409, "book_mailing")
            if not record["reader_pages"] or record["status"] not in BOOK_DELIVERABLE_STATUSES:
                raise RequestError(409, "book_reader")
            renew = action == "renew"
            if renew and not self.book_link_available(db, email, identifier):
                raise RequestError(409, "book_reader")
            token = secrets.token_urlsafe(32) if renew else ""
            link = f"{self.server.origin}/book-gift#{token}" if token else ""
            db.execute("UPDATE book_gifts SET access_digest=? WHERE email=? AND id=?",
                       (digest(token) if token else None, email, identifier))
            db.execute("""UPDATE book_fulfillment SET gift_url=?,version=version+1,updated=?
                          WHERE email=? AND id=?""", (link, int(time.time()), email, identifier))
            return self.admin_book_record(db, email, identifier)

    def book_link_available(self, db, owner, identifier, *, legacy=False):
        if not result_valid(db, "book", owner, identifier):
            return False
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sales'").fetchone():
            sale = db.execute("""SELECT state,refund_started FROM sales
                                 WHERE email=? AND id=? AND product='book'""", (owner, identifier)).fetchone()
            if sale:
                return sale["state"] == "delivered" and sale["refund_started"] is None
        # Previous local or manually fulfilled records can predate the payment ledger.
        return legacy or self.manual_book_link() or self.private_book_fixture(owner)

    def book_reader(self):
        if self.headers.get("Origin") != self.server.origin:
            raise RequestError(403, "origin")
        body = self.body()
        token = body.get("token")
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            raise RequestError(404, "missing")
        # Never return the identifier, customer details, PDF, or source files.
        # Check the capability and access period again on every page request.
        with closing(self.server.connect()) as db:
            db.execute("BEGIN")
            row = db.execute("""SELECT g.email,g.id,g.page_count,g.revision FROM book_gifts g
                                JOIN book_fulfillment f USING(email,id) WHERE g.access_digest=?
                                AND f.status IN ('ready','sent') AND f.pdf IS NOT NULL""",
                             (digest(token),)).fetchone()
            if not row or not self.book_link_available(db, row["email"], row["id"]):
                raise RequestError(404, "missing")
            if set(body) == {"token"}:
                self.send_json({"count":row["page_count"], "revision":row["revision"]})
                return
            pos = body.get("page")
            if (set(body) != {"token","page","revision"} or type(pos) is not int
                    or not 1 <= pos <= row["page_count"] or type(body.get("revision")) is not int):
                raise RequestError(400, "book_pages")
            if row["revision"] != body["revision"]:
                raise RequestError(409, "book_stale")
            page = db.execute("SELECT jpeg FROM book_gift_pages WHERE email=? AND id=? AND position=?",
                              (row["email"], row["id"], pos)).fetchone()
            if not page:
                raise RequestError(404, "missing")
        self.reply(200, page["jpeg"], "image/jpeg", headers=(("X-Robots-Tag", "noindex, noarchive"),))

    def admin_book_record(self, db, email, identifier):
        record = book_order_record(db, email, identifier)
        if record is None:
            raise RequestError(404, "admin_record")
        source = db.execute("SELECT position,name,mime,length(content) AS size FROM book_sources WHERE email=? AND id=? ORDER BY position",
                            (email, identifier))
        history = db.execute("SELECT status,updated FROM book_status_history WHERE email=? AND id=? ORDER BY version",
                             (email, identifier))
        delivery = db.execute("SELECT state,updated FROM book_mail_delivery WHERE email=? AND id=?", (email, identifier)).fetchone()
        mail = dict(delivery) if delivery else None
        if mail and mail["state"] == "sending" and mail["updated"] + 180 <= time.time():
            mail["state"] = "uncertain"
        gift = db.execute("SELECT page_count FROM book_gifts WHERE email=? AND id=?", (email, identifier)).fetchone()
        return {**record, "volume": BOOK_VOLUMES[book_volume(record["volume"])][0],
                "reader_pages": gift["page_count"] if gift else 0, "manual_link": self.manual_book_link(),
                "files": [{**row, "name": source_download_name(row["name"], row["mime"])} for row in source], "mail": mail,
                "history": [{"status": "new", "updated": record["created"]}, *map(dict, history)]}

    def admin_book_update(self, db, email, identifier, body, pdf=None, pages=()):
        stage, version = body.get("status"), body.get("version")
        if not isinstance(stage, str) or stage not in BOOK_STATUSES or type(version) is not int or version < 0:
            raise RequestError(400, "admin_query")
        link = book_gift_url(body.get("gift_url", ""))
        if "pdf" in body:
            pdf = book_upload(body["pdf"], BOOK_PDF_LIMIT, "book_pdf")
        if pdf is not None:
            if not pdf.startswith(b"%PDF-"):
                raise RequestError(400, "book_pdf")
            scan_book_sources(self.server.clamd_socket, [("book.pdf", "application/pdf", pdf)])
        with db:
            db.execute("BEGIN IMMEDIATE")
            record = book_order_record(db, email, identifier)
            if not record:
                raise RequestError(404, "admin_record")
            if record["version"] != version:
                raise RequestError(409, "book_stale")
            if db.execute("""SELECT 1 FROM book_mail_delivery WHERE email=? AND id=? AND state='sending' AND updated>?""",
                          (email, identifier, int(time.time()) - 180)).fetchone():
                raise RequestError(409, "book_mailing")
            if stage in BOOK_DELIVERABLE_STATUSES and pdf is None and not record["has_pdf"]:
                raise RequestError(400, "book_pdf_required")
            gift = db.execute("SELECT access_digest FROM book_gifts WHERE email=? AND id=?", (email, identifier)).fetchone()
            available = stage in BOOK_DELIVERABLE_STATUSES
            if pages:
                if not available or link or pdf is None or (not gift and stage != "ready"):
                    raise RequestError(400, "book_reader")
                if not gift and not (self.manual_book_link() or self.private_book_fixture(email)):
                    store = self.server.payments
                    if not store or not db.execute("""SELECT 1 FROM sales WHERE email=? AND id=? AND product='book'
                              AND shop=? AND mode=? AND state IN ('processing','delivered')
                              AND first_check='succeeded' AND refund_started IS NULL""",
                              (email, identifier, store.shop, store.mode)).fetchone():
                        raise RequestError(409, "book_reader")
                if gift:
                    if not gift["access_digest"] or not self.book_link_available(db, email, identifier):
                        raise RequestError(409, "book_reader")
                    link = record["gift_url"]
                else:
                    token = secrets.token_urlsafe(32)
                    link = f"{self.server.origin}/book-gift#{token}"
            elif gift:
                if pdf is not None or not available or link:
                    raise RequestError(400, "book_reader")
                link = record["gift_url"]
            elif not self.manual_book_link() and (link or available):
                # Old links are still readable, but cannot be submitted as new deliveries.
                raise RequestError(400, "book_reader")
            if pdf is None and stage == record["status"] and link == record["gift_url"]:
                return self.admin_book_record(db, email, identifier)
            if pdf is not None:
                self.reserve_order_space(db, email, len(pdf) + sum(map(len, pages)), book_pdf_for=identifier)
            if self.server.payments:
                self.payment_action(self.server.payments.book_update, db, email, identifier, stage in BOOK_DELIVERABLE_STATUSES, link)
            updated = int(time.time())
            db.execute("""INSERT INTO book_fulfillment VALUES (?,?,?,?,?,?,?)
                          ON CONFLICT (email,id) DO UPDATE SET status=excluded.status,version=excluded.version,
                             updated=excluded.updated,gift_url=excluded.gift_url,pdf=COALESCE(excluded.pdf,book_fulfillment.pdf)""",
                       (email, identifier, stage, version + 1, updated, link, pdf))
            if stage in BOOK_DELIVERABLE_STATUSES:
                place_result(db, "book", email, identifier, updated)
            if pages:
                if gift:
                    db.execute("UPDATE book_gifts SET page_count=?,revision=revision+1 WHERE email=? AND id=?",
                               (len(pages), email, identifier))
                    db.execute("DELETE FROM book_gift_pages WHERE email=? AND id=?", (email, identifier))
                else:
                    db.execute("INSERT INTO book_gifts VALUES (?,?,?,?,1)", (email, identifier, digest(token), len(pages)))
                db.executemany("INSERT INTO book_gift_pages VALUES (?,?,?,?)",
                               ((email, identifier, i, jpeg) for i, jpeg in enumerate(pages, 1)))
            if stage != record["status"]:
                db.execute("INSERT INTO book_status_history VALUES (?,?,?,?,?)", (email, identifier, version + 1, stage, updated))
            return self.admin_book_record(db, email, identifier)

    def admin_book_send(self, db, email, identifier, version):
        if type(version) is not int or version < 0:
            raise RequestError(400, "admin_query")
        with db:
            db.execute("BEGIN IMMEDIATE")
            order = self.admin_book_record(db, email, identifier)
            mail = order["mail"]
            if mail and mail["state"] == "sent":
                return order
            if mail and mail["state"] in ("sending", "uncertain"):
                raise RequestError(409, "book_mailing" if mail["state"] == "sending" else "book_mail_uncertain")
            if order["version"] != version:
                raise RequestError(409, "book_stale")
            if (order["status"] != "ready" or not order["has_pdf"] or not order["gift_url"]
                    or (not self.manual_book_link() and not order["reader_pages"])
                    or not self.book_link_available(db, email, identifier)):
                raise RequestError(400, "book_mail_materials")
            db.execute("""INSERT INTO book_mail_delivery VALUES (?,?,'sending',?)
                          ON CONFLICT (email,id) DO UPDATE SET state='sending',updated=excluded.updated""",
                       (email, identifier, int(time.time())))

        try:
            self.server.send_ready("book", email, identifier)
        except (OSError, MailDeliveryUncertain) as error:
            uncertain = isinstance(error, MailDeliveryUncertain)
            with db:
                db.execute("UPDATE book_mail_delivery SET state=?,updated=? WHERE email=? AND id=?",
                           ("uncertain" if uncertain else "failed", int(time.time()), email, identifier))
            raise RequestError(502, "book_mail_uncertain" if uncertain else "book_mail_failed") from None

        sent = int(time.time())
        with db:
            db.execute("UPDATE book_mail_delivery SET state='sent',updated=? WHERE email=? AND id=?", (sent, email, identifier))
            notify_result(db, "book", email, identifier, sent)
            changed = db.execute("UPDATE book_fulfillment SET status='sent',version=?,updated=? WHERE email=? AND id=? AND version=?",
                                 (version + 1, sent, email, identifier, version))
            if changed.rowcount:
                db.execute("INSERT INTO book_status_history VALUES (?,?,?,?,?)", (email, identifier, version + 1, "sent", sent))
            return self.admin_book_record(db, email, identifier)

    def admin(self, method, path, db):
        keys = self.server.admin_keys
        if not keys or (self.server.preview_host and not self.server.private_access(self.server.admin_email)):
            raise RequestError(404, "missing")
        secure = "; Secure" if self.server.secure else ""
        name = self.admin_cookie_name()
        same_site = f"; Path=/; HttpOnly; SameSite=Strict{secure}"
        session = self.session_token(name)
        active = keys.is_active(db, session)
        # A valid independent admin session may continue until it expires. Only
        # the verified owner can see the sign-in page or initiate a new session.
        owner = self.account(db)
        if not active and owner != keys.email:
            raise RequestError(404, "missing")
        if method == "GET" and path in (ADMIN_ENTRY, ADMIN_ENTRY + "/"):
            nonce = secrets.token_urlsafe(24)
            csp = ("default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; "
                   f"script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; connect-src 'self'; img-src data:")
            markup = site_templates()[3 if active else 4].replace(b"ADMIN_NONCE", nonce.encode())
            # Admin CSP allows inline images only. Keep the local storefront logo.
            markup = markup.replace(b"ADMIN_WORDMARK", administrator_wordmark())
            if active:
                csp = csp.replace("script-src ", "script-src 'strict-dynamic' ") + "; worker-src 'self'; font-src blob: data:"
            if active and self.server.payments:
                markup = markup.replace(b'id="sales" hidden', b'id="sales"')
                markup = markup.replace(b'id="nav-papers" hidden', b'id="nav-papers"')
            if not active:
                if keys.has_key(db):
                    mode = b"recovery" if keys.setup_record(db, recovery=True) else b"login"
                else:
                    mode = b"setup" if keys.can_bootstrap(db, owner) else b"locked"
                markup = markup.replace(b"ADMIN_ACCESS_MODE", mode)
                password_mode, _ = AdminPassword(self.server).state(db)
                markup = markup.replace(b"ADMIN_PASSWORD_MODE", password_mode.encode())
            self.reply(200, markup, "text/html; charset=utf-8", headers=(
                ("Content-Security-Policy", csp), ("X-Robots-Tag", "noindex, nofollow"),
            ))
            return
        if method == "POST" and path in ("/api/admin/password/begin", "/api/admin/password/finish"):
            if owner != keys.email:
                raise RequestError(404, "missing")
            passwords = AdminPassword(self.server)
            request = self.body(4096)
            if path.endswith("/begin"):
                flow, code = passwords.begin(db, request, self.session_token(), self.reserve_login_mail, self.client_ip())
                try:
                    self.server.send_login(owner, code, None)
                except (OSError, smtplib.SMTPException, MailDeliveryUncertain):
                    with db:
                        db.execute("DELETE FROM admin_password_codes WHERE token=?", (digest(flow),))
                    raise RequestError(503, "admin_mail") from None
                self.send_json({"flow": flow})
            else:
                result = passwords.finish(db, request, self.session_token(), session)
                self.send_json({}, cookie=f"{name}={result}; Max-Age={ADMIN_SESSION_AGE}{same_site}")
            return
        if method == "POST" and path in ("/api/admin/authenticate/begin", "/api/admin/authenticate/finish",
                                          "/api/admin/register/begin", "/api/admin/register/finish"):
            if owner != keys.email:
                raise RequestError(404, "missing")
            _, _, _, action, stage = path.split("/")
            request = self.body(64 * 1024)
            identity = (session, owner, self.session_token())
            if stage == "begin":
                result = keys.begin(db, action, request, *identity, self.client_ip())
                self.send_json(result)
            else:
                result = keys.finish(db, action, request, *identity)
                cookie = f"{name}={result}; Max-Age={ADMIN_SESSION_AGE}{same_site}" if result else None
                self.send_json({}, cookie=cookie)
            return
        if method == "POST" and path == "/api/admin/logout":
            with db:
                self.end_admin_session(db)
                db.execute("DELETE FROM admin_password_codes WHERE binding=?", (self.session_token(),))
            self.send_json({}, cookie=f"{name}=; Max-Age=0{same_site}")
            return
        if not active:
            raise RequestError(404, "missing")
        if method == "POST" and path == "/api/admin/telegram":
            bot = self.server.payments and self.server.payments.telegram
            if not bot:
                raise RequestError(409, "telegram_disabled")
            self.send_json(self.payment_action(bot.admin, db, session, self.body(2048)))
            return
        if method == "POST" and path in ("/api/admin/book/preview", "/api/admin/book/preview/letter"):
            self.admin_preview(edit=path.endswith("/letter"))
            return
        if self.server.payments and method == "POST" and path in (
                "/api/admin/newspaper/publish", "/api/admin/newspaper/correct"):
            with self.upload_slot():
                sales = self.server.payments
                save = sales.correct_paper if path.endswith("/correct") else sales.publish_paper
                self.send_json(self.payment_action(save, db, self.body(ORDER_LIMIT), self.reserve_order_space))
            return
        if self.server.payments and method == "POST" and path == "/api/admin/newspaper/replace-link":
            self.send_json(self.payment_action(self.server.payments.replace_gift_link,db,self.body()))
            return
        if self.server.payments and method == "POST" and path == "/api/admin/newspaper/revoke":
            self.send_json(self.payment_action(self.server.payments.revoke_gift,db,self.body()))
            return
        if self.server.payments and method == "POST" and path in (
                "/api/admin/newspapers", "/api/admin/newspaper/brief", "/api/admin/newspaper/source"):
            body = self.body()
            sales = self.server.payments
            if path == "/api/admin/newspapers":
                self.send_json(self.payment_action(sales.paper_queue, db, body))
                return
            with self.upload_slot():
                row, data = self.payment_action(sales.paper_materials, db, body)
                if path.endswith("/source"):
                    i = body.get("position")
                    if type(i) is not int or not 0 <= i < len(data["photos"]):
                        raise RequestError(404, "admin_record")
                    name, mime, content = paper_source(data["photos"][i], i)
                    scan_book_sources(self.server.clamd_socket, [(name,mime,content)])
                    self.reply_book_file(content, mime, name)
                    return
                photos = [dict(question=f["question"], position=i, format=f.get("format","jpg"))
                          for i,f in enumerate(data["photos"])]
                self.send_json(dict(id=row["id"], email=row["email"], paid=row["paid"],
                                    input=data["input"], photos=photos,
                                    pairs=data.get("pairs", data.get("crossword", []))))
            return
        if self.server.payments and method == "POST" and path == "/api/admin/newspaper/resend":
            self.send_json(self.payment_action(self.server.payments.resend, db, self.body()))
            return
        if self.server.payments and method == "POST" and path in ("/api/admin/payments", "/api/admin/refund"):
            body = self.body()
            sales = self.server.payments
            result = (self.payment_action(sales.listing, db, None, body.get("page", 0), body.get("query", ""), body.get("state", ""))
                      if path.endswith("/payments") else self.payment_action(sales.queue_refund, db, body))
            self.send_json(result)
            return
        if (method, path) == ("POST", "/api/admin/work"):
            self.admin_work_queue(db, self.body())
            return
        if (method, path) == ("POST", "/api/admin/requests"):
            self.admin_product_requests(db)
            return
        if method != "POST" or path not in ("/api/admin/customers", "/api/admin/customer", "/api/admin/order",
                                            "/api/admin/pdf", "/api/admin/brief", "/api/admin/books", "/api/admin/statistics",
                                            "/api/admin/book/update", "/api/admin/book/source", "/api/admin/book/pdf",
                                            "/api/admin/book/send", "/api/admin/book/gift"):
            raise RequestError(404, "missing")
        if path == "/api/admin/book/update":
            with self.upload_slot():
                if self.headers.get_content_type() == "application/octet-stream":
                    body, pdf, pages = self.book_reader_upload()
                else:
                    body = self.body(8192 + 4 * ((BOOK_PDF_LIMIT + 2) // 3))
                    pdf, pages = None, ()
                email, identifier = email_address(body.get("email")), body.get("id")
                if not isinstance(identifier, str) or not ORDER_ID.fullmatch(identifier):
                    raise RequestError(400, "admin_query")
                self.send_json(self.admin_book_update(db, email, identifier, body, pdf, pages))
            return
        body = self.body()
        if path == "/api/admin/statistics":
            self.admin_statistics(db, body)
            return
        if path == "/api/admin/books":
            self.admin_book_dashboard(db, body)
            return
        if path == "/api/admin/customers":
            query, offset = body.get("query", ""), body.get("offset", 0)
            if not isinstance(query, str) or len(query) > 254 or type(offset) is not int or not 0 <= offset <= 2147483647:
                raise RequestError(400, "admin_query")
            query = query.strip().casefold()
            db.create_function("casefold", 1, str.casefold, deterministic=True)
            store = self.server.payments
            active_papers, extra = "", ()
            if store:
                active_papers = """OR EXISTS (SELECT 1 FROM sales s WHERE s.email=c.email AND s.shop=?4
                    AND s.mode=?5 AND s.product='newspaper' AND s.state='processing'
                    AND s.payload IS NOT NULL AND instr(s.id,?1)>0)"""
                extra = (store.shop,store.mode)
            rows = db.execute(
                f"""SELECT c.email, c.created,
                          (SELECT COUNT(*) FROM orders WHERE email=c.email) AS newspapers,
                          (SELECT COUNT(*) FROM book_briefs WHERE email=c.email) AS books
                   FROM customers c
                   WHERE ?1='' OR instr(c.email,?1)>0
                      OR EXISTS (SELECT 1 FROM orders o WHERE o.email=c.email
                                 AND (instr(o.id,?1)>0 OR instr(casefold(o.title),?1)>0))
                      OR EXISTS (SELECT 1 FROM book_briefs b WHERE b.email=c.email
                                 AND (instr(b.id,?1)>0 OR instr(casefold(b.hero),?1)>0))
                      {active_papers}
                   ORDER BY c.created DESC, c.email LIMIT ?2 OFFSET ?3""",
                (query, ADMIN_PAGE_SIZE + 1, offset,*extra),
            ).fetchall()
            counts = db.execute("""SELECT (SELECT COUNT(*) FROM customers) AS customers,
                                          (SELECT COUNT(*) FROM orders) AS newspapers,
                                          (SELECT COUNT(*) FROM book_briefs) AS books""").fetchone()
            self.send_json({"customers": [dict(row) for row in rows[:ADMIN_PAGE_SIZE]], "totals": dict(counts),
                            "pageSize": ADMIN_PAGE_SIZE, "more": len(rows) > ADMIN_PAGE_SIZE})
            return
        email = email_address(body.get("email"))
        if path == "/api/admin/customer":
            db.execute("BEGIN")
            customer = db.execute("SELECT email,created FROM customers WHERE email=?", (email,)).fetchone()
            if not customer:
                raise RequestError(404, "admin_record")
            orders = db.execute("SELECT id,title,theme,created FROM orders WHERE email=? ORDER BY created DESC,id DESC", (email,))
            briefs = db.execute(f"""SELECT {BOOK_ORDER_META}, f.pdf IS NOT NULL AS has_pdf,
                                      (SELECT COUNT(*) FROM book_sources s WHERE s.email=b.email AND s.id=b.id) AS files
                                      FROM {BOOK_ORDER_JOIN} WHERE b.email=? ORDER BY b.created DESC,b.id DESC""",
                                (BOOK_DEFAULT_VOLUME, email))
            pending = []
            if self.server.payments:
                store = self.server.payments
                pending = [dict(row) for row in db.execute("""SELECT id,paid FROM sales WHERE
                    email=? AND shop=? AND mode=? AND product='newspaper' AND state='processing'
                    AND payload IS NOT NULL AND refund_started IS NULL ORDER BY paid,id""",
                    (email,store.shop,store.mode))]
            self.send_json({"customer": dict(customer), "orders": [dict(row) for row in orders],
                            "briefs": [dict(row) for row in briefs], "pending":pending})
            return
        identifier = body.get("id")
        if not isinstance(identifier, str) or not ORDER_ID.fullmatch(identifier):
            raise RequestError(400, "admin_query")
        product = "book" if path == "/api/admin/brief" or path.startswith("/api/admin/book/") else "newspaper"
        if not result_valid(db, product, email, identifier):
            raise RequestError(404, "admin_record")
        if path == "/api/admin/brief":
            db.execute("BEGIN")
            self.send_json(self.admin_book_record(db, email, identifier))
            return
        if path == "/api/admin/book/gift":
            self.send_json(self.change_book_link(db, email, identifier, body))
            return
        if path == "/api/admin/book/send":
            self.send_json(self.admin_book_send(db, email, identifier, body.get("version")))
            return
        if path == "/api/admin/book/pdf":
            self.reply_book_pdf(db, email, identifier)
            return
        if path == "/api/admin/book/source":
            position = body.get("position")
            if type(position) is not int or not 0 <= position < BOOK_SOURCE_COUNT:
                raise RequestError(400, "admin_query")
            row = db.execute("SELECT name,mime,content FROM book_sources WHERE email=? AND id=? AND position=?",
                             (email, identifier, position)).fetchone()
            if not row:
                raise RequestError(404, "admin_record")
            with self.upload_slot():
                scan_book_sources(self.server.clamd_socket, [tuple(row)])
                self.reply_book_file(row["content"], row["mime"], source_download_name(row["name"], row["mime"]))
            return
        if path == "/api/admin/pdf":
            row = db.execute("SELECT json_extract(content, '$.pdf') AS pdf FROM orders WHERE email=? AND id=?",
                             (email, identifier)).fetchone()
            if not row or not row["pdf"]:
                raise RequestError(404, "admin_record")
            self.reply(200, base64.b64decode(row["pdf"]), "application/pdf", headers=(
                ("Content-Disposition", f'attachment; filename="newspaper-{identifier}.pdf"'),
            ))
            return
        page = body.get("page", 0)
        if type(page) is not int or not 0 <= page < NEWSPAPER_PAGE_LIMIT:
            raise RequestError(400, "admin_query")
        db.execute("BEGIN")  # Read the page and its revision from the same snapshot.
        row = db.execute(
            """SELECT title,theme,created,json_array_length(content, '$.pages') AS total,
                      json_extract(content, ?) AS page FROM orders WHERE email=? AND id=?""",
            (f"$.pages[{page}]", email, identifier),
        ).fetchone()
        if not row or row["page"] is None:
            raise RequestError(404, "admin_record")
        result = {**dict(row), "page": json.loads(row["page"])}
        if self.server.payments:
            correction = self.server.payments.paper_revision(db, email, identifier)
            if correction:
                result["correction"] = correction
        self.send_json(result)

    def postcard_request(self, method, path, query):
        if not self.server.demo:
            raise RequestError(404, "missing")
        if method == "POST" and self.headers.get("Origin") != self.server.origin:
            raise RequestError(403, "origin")
        module = self.server.postcard_demo
        cards = self.server.postcards
        theme = parse_qs(query, keep_blank_values=True).get("theme", ["new-year"])[0]
        if path == "/postcard/":
            path = "/postcard"
        try:
            if path == "/postcard" or path.startswith("/postcard/"):
                if method not in ("GET", "HEAD"):
                    raise RequestError(405, "method")
                status = 200
                token = path.removeprefix("/postcard/")
                if path == "/postcard/sample-gift":
                    markup = module.sample_gift()
                elif path == "/postcard" or token == "demo" or module.TOKEN.fullmatch(token):
                    markup = module.page()
                    if path != "/postcard":
                        try:
                            cards.metadata(token, theme)
                        except module.PostcardError:
                            status = 404  # Still render the friendly recipient page for expired links.
                else:
                    raise RequestError(404, "postcard_missing")
                csp = ("default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                       "font-src 'self' data:; img-src 'self' data:; connect-src 'self'; "
                       "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
                self.reply(status, markup, "text/html; charset=utf-8", headers=(("Content-Security-Policy", csp),))
                return
            if (method, path) == ("POST", "/api/postcards"):
                self.send_json(cards.create(self.body(20 * 1024)), status=201)
                return
            parts = path.split("/")
            if len(parts) in (4, 5) and (parts[3] == "demo" or module.TOKEN.fullmatch(parts[3])):
                if method == "GET" and len(parts) == 4:
                    self.send_json(cards.metadata(parts[3], theme))
                    return
                if method == "POST" and len(parts) == 5 and parts[4] == "unlock":
                    self.send_json(cards.unlock(parts[3], theme, self.body(2048).get("answer")))
                    return
            raise RequestError(404, "postcard_missing")
        except module.PostcardError as error:
            raise RequestError(error.status, error.code) from None

    def payment_action(self, action, *args):
        from payments import PaymentError
        try:
            return action(*args)
        except PaymentError as error:
            raise RequestError(error.status, error.code) from None

    def storefront_page(self, markup, canonical_path, *, indexable=False):
        # Existing templates also serve private and demo routes. Only public
        # pages advertise sharing previews and structured data.
        head, end, body = markup.partition(b"</head>")
        head = re.sub(rb'<meta property="og:[^>]*>', b"", head)
        if self.server.public_site:
            url = PUBLIC_STOREFRONT_ORIGIN + canonical_path
            head += f'<link rel="canonical" href="{url}">\n'.encode()
            if indexable:
                head = re.sub(rb'<title>[^<]*</title>|<meta name="description"[^>]*>', b"", head)
                head += search_head(canonical_path, self.server.checkout_open)
                if canonical_path == "/":
                    head += SEARCH_VERIFICATION + f"<style>{INDEX_STYLE}</style>\n".encode()
                    footer = b'<footer class="store-legal wrap"'
                    body = body.replace(footer, occasion_links().encode() + footer, 1)
                    # These two samples convey what the buyer will receive. Leave
                    # repeated decorative thumbnails and the ribbon out of narration.
                    body = body.replace(b'<div class="signature" aria-hidden="true">', b'<div class="signature">', 1)
                    for edition in ("book", "soviet-new-year"):
                        cover, alt, width, height = COVERS[edition]
                        image = f'src="{cover}" width="{width}" height="{height}" alt="'.encode()
                        body = body.replace(image + b'"', image + escape(alt).encode() + b'"', 1)
                    body = body.replace(b'<canvas class="satin gift-ribbon">', b'<canvas class="satin gift-ribbon" aria-hidden="true">', 1)
                    body = body.replace(b'<svg class="ribbon-fallback"', b'<svg aria-hidden="true" class="ribbon-fallback"', 1)
            elif canonical_path in OCCASIONS:
                head += f'<title>{escape(OCCASIONS[canonical_path].label)} | Допустим</title>'.encode()
            if not self.server.checkout_open:
                head = head.replace(b'<html lang="ru">', b'<html lang="ru" data-showcase>', 1)
        return head + end + body

    def access_page(self, path, status=200, error=""):
        page = ACCESS_PAGE.replace("RETURN_PATH", escape(path, quote=True))
        # The closed-view privacy notice is readable without a password. All private routes stay locked.
        page = page.replace(" NOTICE_STATE", ' open' if path in {"/privacy", "/cookies"} else "")
        page = page.replace("<!-- message -->", f'<p role="alert">{escape(error)}</p>' if error else "")
        # A plain HTML form needs an Origin header. Never include a path or query.
        self.reply(status, page.encode(), "text/html; charset=utf-8", referrer_policy="strict-origin", headers=(
            ("X-Robots-Tag", "noindex, nofollow, noarchive"),
            ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; "
             "frame-ancestors 'none'; form-action 'self'; base-uri 'none'"),
        ))

    def require_view_access(self, method, path):
        access = self.server.storefront_access
        if access is None:
            return True
        pages = {"/", "/books", "/book", "/newspaper", "/account", "/login", *LEGAL_TITLES}
        if method == "POST" and path == "/access":
            if self.headers.get("Origin") != self.server.origin:
                raise RequestError(403, "origin")
            if self.headers.get_content_type() != "application/x-www-form-urlencoded":
                raise RequestError(415, "content")
            try:
                fields = parse_qs(self.read_body(1024).decode(), max_num_fields=2, keep_blank_values=True)
            except ValueError:
                raise RequestError(400, "content") from None
            target = fields.get("next", ["/"])[0]
            if target not in pages:
                target = "/"
            try:
                valid = access.check(self.client_ip(), fields.get("password", [""])[0])
            except RequestError as exc:
                if exc.status != 429:
                    raise
                self.access_page(target, 429, "Слишком много попыток. Попробуйте через пять минут.")
                return False
            if not valid:
                self.access_page(target, 403, "Неверный пароль. Проверьте раскладку и попробуйте ещё раз.")
                return False
            token = access.ticket(self.server, int(time.time()) + ACCESS_LIFETIME)
            cookie = (f"{ACCESS_COOKIE}={token}; Path=/; Max-Age={ACCESS_LIFETIME}; "
                      "Secure; HttpOnly; SameSite=Lax")
            self.reply(303, b"", "text/plain", cookie, headers=(("Location", target),))
            return False
        if access.valid(self.server, self.headers.get("Cookie", "")):
            return True
        if method == "GET" and path == "/api/session":
            # The release timer expects demo=false. Do not query or expose a user session.
            self.send_json({"demo": False, "locked": True})
        elif method in ("GET", "HEAD") and not path.startswith(("/api/", "/assets/")):
            target = path.rstrip("/") or "/"
            self.access_page(target if target in pages else "/")
        else:
            raise RequestError(403, "view_access_required")
        return False

    def dispatch(self, method):
        if self.headers.get("Host") != self.server.host_header:
            raise RequestError(421, "host")
        url = urlsplit(self.path)
        path = url.path
        public = self.server.public_site and self.server.storefront_access is None
        if method in ("GET", "HEAD") and path == "/robots.txt":
            self.reply(200, ROBOTS if public else b"User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8")
            return
        if method in ("GET", "HEAD") and path == "/sitemap.xml":
            if not public:
                raise RequestError(404, "missing")
            self.reply(200, SITEMAP, "application/xml; charset=utf-8")
            return
        # Server-to-server wakeup only. Never grant a browser ticket or trust a
        # payment status here. Payments.sync re-reads the merchant API.
        sales = self.server.payments
        if sales and (method, path) == ("POST", "/api/payments/notifications"):
            with closing(self.server.connect()) as db:
                self.payment_action(sales.notify, db, self.body(128 * 1024))
            self.send_json({})
            return
        if not self.require_view_access(method, path):
            return
        self._postcard_route = (path in ("/postcard", "/api/postcards") or
                                path.startswith(("/postcard/", "/api/postcards/")))
        if self._postcard_route:
            self.postcard_request(method, path, url.query)
            return
        if method in ("GET", "HEAD") and path.startswith(MOVIE_PATH):
            self.serve_preview_movie(path[len(MOVIE_PATH):])
            return
        if method in ("GET", "HEAD") and path.startswith(STOREFRONT_PREFIX):
            self.storefront_asset(path[len(STOREFRONT_PREFIX):])
            return
        canonical = SEARCH_ALIASES.get(path, path)
        if method in ("GET", "HEAD") and (canonical in SEARCH_PAGES or public and canonical in OCCASIONS):
            indexable = public and "order" not in parse_qs(url.query, keep_blank_values=True)
            headers = () if indexable else (("X-Robots-Tag", "noindex, nofollow"),)
            if canonical in OCCASIONS:
                page = occasion_template(canonical, self.server.checkout_open)
            else:
                page = site_templates(creative=self.server.creative_preview)[SEARCH_PAGES[canonical]]
            self.reply(200, self.storefront_page(page, canonical, indexable=indexable),
                       "text/html; charset=utf-8", headers=headers)
            return
        if method == "HEAD":
            raise RequestError(405, "method")
        if method == "GET" and (legal_path := path.removesuffix("/")) in LEGAL_TITLES:
            self.reply(200, self.server.legal_pages[legal_path], "text/html; charset=utf-8", headers=(
                ("X-Robots-Tag", "noindex, nofollow"),
                ("Content-Security-Policy",
                 "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
            ))
            return
        if method == "GET" and path in ("/book-gift", "/book-preview"):
            nonce = secrets.token_urlsafe(24)
            preview = path == "/book-preview"
            template = b"book-preview-template" if preview else b"book-reader-template"
            markup = extract_template(SITE.read_bytes(), template)[0]
            resources = "img-src 'self' blob: data:; font-src 'self'; media-src 'self'" if preview else "img-src blob: data:"
            markup = markup.replace(b"BOOK_WORDMARK", administrator_wordmark())
            self.reply(200, full_page(markup, b"<!-- book-reader-body -->").replace(b"BOOK_NONCE", nonce.encode()),
                       "text/html; charset=utf-8", headers=(("X-Robots-Tag", "noindex, nofollow, noarchive"),
                       ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                        f"script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; {resources}; connect-src 'self'")))
            return
        if method == "POST" and path == "/api/book-preview":
            self.read_preview()
            return
        if method == "POST" and path == "/api/book-gift":
            self.book_reader()
            return
        if method == "GET" and path == "/gift":
            nonce = secrets.token_urlsafe(24)
            markup = extract_template(SITE.read_bytes(),b"gift-reader-template")[0]
            self.reply(200, full_page(markup,b"<!-- gift-reader-body -->").replace(b"GIFT_NONCE",nonce.encode()),
                       "text/html; charset=utf-8", headers=(("X-Robots-Tag","noindex, nofollow, noarchive"),
                       ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                        f"script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self' data: blob:")))
            return
        if method == "POST" and path == "/api/gift":
            if self.headers.get("Origin") != self.server.origin:
                raise RequestError(403,"origin")
            token = self.body().get("token")
            if not isinstance(token,str) or not re.fullmatch(r"[a-f0-9-]{36}\.[a-f0-9]{64}",token):
                raise RequestError(404,"missing")
            identifier, signature = token.split(".")
            with closing(self.server.connect()) as db, self.upload_slot():
                db.execute("BEGIN")
                link = db.execute("SELECT generation FROM newspaper_gifts WHERE id=? AND revoked=0",
                                  (identifier,)).fetchone()
                if not link or not hmac.compare_digest(self.server.gift_signature(identifier,link[0]),signature):
                    raise RequestError(404,"missing")
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sales'").fetchone():
                    raise RequestError(404,"missing")
                row = db.execute("""SELECT o.content,o.email FROM newspaper_gifts g JOIN orders o USING(email,id)
                    JOIN sales s USING(email,id) WHERE g.id=? AND g.revoked=0 AND g.expires>?
                    AND s.state='delivered' AND s.refund_started IS NULL""",(identifier,int(time.time()))).fetchone()
                if not row or not result_valid(db, "newspaper", row["email"], identifier):
                    raise RequestError(404,"missing")
                pages = json.loads(row["content"])["pages"]
                self.send_json({"pages":[dict(jpeg=page["jpeg"],alt=page["alt"]) for page in pages]})
            return
        if method == "GET" and path in ("/book", "/book/"):
            query = parse_qs(url.query, keep_blank_values=True)
            chosen = query.get("volume", [None])[0]
            if self.server.public_site and not self.server.checkout_open and not ORDER_ID.fullmatch(query.get("order", [""])[0]):
                # Old questionnaire links now open the same volume on the shelf.
                shelf = "/books" + ("?" + urlencode({"volume": chosen}) if chosen in BOOK_VOLUMES else "")
                self.reply(302, b"", "text/plain", headers=(("Location", shelf),))
                return
            book = book_page(book_volume(chosen), creative=self.server.creative_preview)
            self.reply(200, book, "text/html; charset=utf-8", headers=(("X-Robots-Tag", "noindex, nofollow"),))
            return
        if method == "GET" and path in ("/account", "/account/", "/login", "/login/"):
            self.reply(200, site_templates()[5], "text/html; charset=utf-8", headers=(("X-Robots-Tag", "noindex, nofollow"),))
            return
        if method == "GET" and path == "/demo-mail" and self.server.demo:
            self.demo_mail()
            return
        if method == "POST" and self.headers.get("Origin") != self.server.origin:
            raise RequestError(403, "origin")
        if method == "POST" and (
                path in {"/api/orders", "/api/book-briefs", "/api/text-edit"}
                or path.startswith(("/api/book-briefs/", "/api/orders/", "/api/photo-generations/"))):
            # Reject before parsing questionnaires, files, voice or other personal material.
            if sales or not self.server.intake_enabled:
                raise RequestError(403, "intake_closed")
            with closing(self.server.connect()) as db:
                self.require_declaration(db, self.account(db, required=True))
        if method == "POST" and path == "/api/crossword":
            if not self.server.questionnaires_enabled:
                raise RequestError(403, "intake_closed")
            with closing(self.server.connect()) as db:
                self.require_declaration(db, self.account(db, required=True))
            with self.upload_slot():
                grid = make_crossword(self.body(8192).get("rows"))
            self.send_json({"grid":grid})
            return
        if method == "POST" and path == "/api/text-edit":
            account = self.require_customer()
            self.send_json(self.server.prepare_edition(
                self.body(128 * 1024),
                reserve=lambda: self.reserve_ai_request(account),
                reserve_horoscope=lambda: self.reserve_ai_request(account, optional=True)))
            return
        if method == "POST" and path == "/api/voice/transcribe":
            self.transcribe_answer()
            return
        if path.startswith("/api/photo-generations/"):
            account = digest("account:" + self.require_customer())
            parts = path.split("/")[3:]
            access = self.headers.get("X-Newspaper-Generation")
            if not parts or not IDENTIFIER.fullmatch(parts[0]):
                raise RequestError(404, "missing")
            queue = self.server.videos
            if len(parts)==1 and method=="POST":
                if queue.provider is None:
                    raise RequestError(503, "generation_offline")
                with self.upload_slot():
                    self.send_json(queue.start(parts[0], access, account, self.body(BATCH_LIMIT)))
            elif len(parts)==1 and method=="GET":
                self.send_json(queue.status(parts[0], access, account))
            elif len(parts)==3 and parts[2]=="video" and method=="GET" and IDENTIFIER.fullmatch(parts[1]):
                self.reply(200, queue.video(parts[0], access, account, parts[1]), "video/mp4")
            else:
                raise RequestError(404, "missing")
            return
        with closing(self.server.connect()) as db:
            if path in (ADMIN_ENTRY, ADMIN_ENTRY + "/") or path.startswith("/api/admin/"):
                self.admin(method, path, db)
            elif sales and method == "GET" and path.startswith("/api/payments/offer/"):
                offer = self.payment_action(sales.accepted_offer, db, self.account(db, required=True),
                                            path.removeprefix("/api/payments/offer/"))
                self.reply(200, offer, "text/html; charset=utf-8", headers=(
                    ("X-Robots-Tag", "noindex, nofollow"),
                    ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"),
                ))
            elif sales and path == "/api/payments" and method in ("GET", "POST"):
                email = self.account(db, required=True)
                result = (self.payment_action(sales.checkout, self, db, email)
                          if method == "POST" else sales.listing(db, email))
                self.send_json(result)
            elif (method, path) == ("GET", "/api/legal"):
                self.send_json(self.legal_state(db, self.account(db, required=True)))
            elif (method, path) == ("POST", "/api/legal"):
                self.legal_choice(db)
            elif (method, path) == ("GET", "/api/session"):
                session = {**self.account_identity(self.account(db)), "demo": self.server.synthetic_checkout}
                if self.server.dictation_available:
                    session["dictation"] = True
                if self.server.form_preview:
                    session["formPreview"] = True
                if self.server.client_access or self.server.public_registration:
                    session["registration"] = True
                if self.server.client_access:
                    session["intake"] = True
                if sales:
                    session.update(payments=True, intake=sales.enabled, demo=False, paymentMode=sales.mode)
                    if sales.enabled:
                        session.update(checkout=sales.mode, offer=sha256(self.server.legal_pages["/oferta"]).hexdigest())
                self.send_json(session)
            elif path in ("/api/requests", "/api/requests/cancel") and method in ("GET", "POST"):
                self.product_requests(method, path, db)
            elif (method, path) == ("POST", "/api/login/request"):
                self.request_login(db)
            elif (method, path) == ("POST", "/api/login/verify"):
                self.verify_login(db)
            elif (method, path) == ("POST", "/api/logout"):
                with db:
                    self.end_admin_session(db)
                    db.execute("DELETE FROM sessions WHERE token=?", (self.session_token(),))
                self.send_json({}, cookie=self.session_cookie())
            elif path == "/api/book-briefs" or path.startswith("/api/book-briefs/"):
                self.book_briefs(method, path, db)
            elif (method, path) == ("GET", "/api/orders"):
                account = self.account(db, required=True)
                rows = db.execute(f"""SELECT o.id,o.title,o.theme,o.created FROM orders o
                    LEFT JOIN result_windows w ON w.product='newspaper' AND w.email=o.email AND w.id=o.id
                    LEFT JOIN newspaper_gifts g ON g.email=o.email AND g.id=o.id WHERE o.email=?1
                    AND (w.expires IS NULL OR w.expires>?2) AND (g.expires IS NULL OR g.expires>?2)
                    {customer_result_filter(db, "newspaper")}
                    ORDER BY o.created DESC""", (account, int(time.time())))
                self.send_json({"orders": [dict(row) for row in rows]})
            elif (method, path) == ("POST", "/api/orders"):
                self.submit_newspaper(db, self.account(db, required=True))
            elif method == "GET" and path.startswith("/api/orders/") and ORDER_ID.fullmatch(path.rsplit("/",1)[-1]):
                account = self.account(db, required=True)
                row = db.execute(f"""SELECT o.id,o.title,o.theme,o.content FROM orders o
                                     WHERE o.email=? AND o.id=? {customer_result_filter(db, "newspaper")}""",
                                 (account, path.rsplit("/",1)[-1])).fetchone()
                if not row or not result_valid(db, "newspaper", account, row["id"]):
                    raise RequestError(404, "order_missing")
                self.send_json({"id": row["id"], "title": row["title"], "theme": row["theme"], **json.loads(row["content"])})
            else:
                raise RequestError(404, "missing")

    def handle_request(self, method):
        try:
            self.dispatch(method)
        except (RequestError, VideoError, TextEditError, PasskeyError) as error:
            self.close_connection = True
            self.send_json({"error": error.code}, error.status)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True

    def do_HEAD(self):
        self.handle_request("HEAD")

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true", help="use a local test inbox for .test addresses")
    parser.add_argument("--demo-host", choices=("127.0.0.1", "localhost"), default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data", type=Path, default=DEFAULT_DATA)
    args = parser.parse_args()
    origin = f"http://{args.demo_host}:{args.port}" if args.demo else os.environ.get("NEWSPAPER_ORIGIN", "").rstrip("/")
    parsed = urlsplit(origin)
    if not args.demo and (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                          or parsed.path or parsed.query or parsed.fragment):
        parser.error("Set NEWSPAPER_ORIGIN to the public HTTPS origin. For a local test use --demo.")
    if not args.demo and not all(os.environ.get(key) for key in ("NEWSPAPER_SMTP_HOST", "NEWSPAPER_SMTP_FROM")):
        parser.error("Set NEWSPAPER_SMTP_HOST and NEWSPAPER_SMTP_FROM.")
    site_templates()  # Validate the release and warm the first visit before accepting traffic.
    args.data.mkdir(parents=True, exist_ok=True)
    with SiteServer(args.port, args.data, origin, args.demo) as server:
        print(f"Допустим, · {origin}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
