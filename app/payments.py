"""One-stage YooKassa payments. A notification only schedules a fresh API read."""
import base64
from contextlib import closing
from datetime import datetime
from hashlib import sha256
from http.client import HTTPSConnection, HTTPException
import json
import os
import re
import sqlite3
import sys
import secrets
import tempfile
import threading
import time
from urllib.parse import urlsplit

from newspaper_text import questionnaire_input, EDITORIAL_VOICES, QUESTION_LIMITS

SCHEMA = """
CREATE TABLE IF NOT EXISTS sales (
 id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES customers(email),
 shop TEXT NOT NULL, mode TEXT NOT NULL, product TEXT NOT NULL, amount INTEGER NOT NULL,
 vat INTEGER NOT NULL, subject TEXT NOT NULL, offer TEXT NOT NULL, fingerprint TEXT NOT NULL,
 created INTEGER NOT NULL, paid INTEGER, delivered INTEGER, provider_id TEXT UNIQUE,
 state TEXT NOT NULL DEFAULT 'creating', redirect TEXT, payload TEXT,
 first_check TEXT, close_id TEXT UNIQUE, close_check TEXT, close_started INTEGER,
 refund_id TEXT UNIQUE, refund_started INTEGER, refund_check TEXT, refunded INTEGER,
 due INTEGER DEFAULT 0, error TEXT, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sales_owner ON sales(email,created);
CREATE INDEX IF NOT EXISTS sales_work ON sales(shop,mode,due);
CREATE INDEX IF NOT EXISTS sales_live_reports ON sales(shop,state,paid)
    WHERE mode='live' AND refund_started IS NULL AND refunded IS NULL;
CREATE TABLE IF NOT EXISTS owner_bot (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), binding TEXT NOT NULL, cursor INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_alerts (
    sale TEXT PRIMARY KEY REFERENCES sales(id) ON DELETE CASCADE,
    binding TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent INTEGER
);
CREATE INDEX IF NOT EXISTS owner_alert_due ON owner_alerts(binding,due) WHERE sent IS NULL;
CREATE TABLE IF NOT EXISTS sale_offers (hash TEXT PRIMARY KEY, html BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS sale_policies (
    sale TEXT NOT NULL REFERENCES sales(id), path TEXT NOT NULL,
    version TEXT NOT NULL REFERENCES legal_documents(version),
    PRIMARY KEY (sale,path)
);
"""
NAMES = {"book": "Создание персональной книги", "newspaper": "Создание персональной газеты"}
ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
RETRY_LIMIT = 23 * 3600


class PaymentError(Exception):
    def __init__(self, code="payment_unavailable", status=503):
        self.code, self.status = code, status
        super().__init__(code)


def require(ok, code="payment_mismatch", status=409):
    if not ok:
        raise PaymentError(code, status)


def now():
    return int(time.time())


def capture_time(obj, created):
    """Use the verified charge time even after a delayed notification or outage."""
    current = now()
    raw = obj.get("captured_at")
    if raw is None:  # Existing test integrations and legacy payments can omit this field.
        return current
    try:
        instant = datetime.fromisoformat(raw)
        require(instant.tzinfo is not None)
        stamp = int(instant.timestamp())
    except (TypeError, ValueError, OverflowError, OSError):
        raise PaymentError("payment_mismatch", 409) from None
    require(created - 300 <= stamp <= current + 300)
    return stamp


def money(row):
    return {"value": f"{row['amount']}.00", "currency": "RUB"}


def receipt(row, final=False):
    return {"customer": {"email": row["email"]}, "items": [{
        "description": NAMES[row["product"]], "quantity": "1.00", "measure": "piece",
        "amount": money(row), "vat_code": row["vat"], "payment_subject": row["subject"],
        "payment_mode": "full_payment" if final else "full_prepayment",
    }]}


def creation(row, origin):
    return {"amount": money(row), "capture": True,
            "confirmation": {"type": "redirect", "return_url": origin + "/account?payment=" + row["id"]},
            "description": NAMES[row["product"]] + " · " + row["id"],
            "metadata": {"order_id": row["id"]}, "receipt": receipt(row)}


class YooKassa:
    """Fixed HTTPS destination, no redirects, no payloads or credentials in logs."""
    def __init__(self, shop, key):
        self.auth = "Basic " + base64.b64encode(f"{shop}:{key}".encode()).decode()

    def call(self, endpoint, data=None, key=None):
        headers = {"Authorization": self.auth, "Accept": "application/json"}
        body = None
        if data is not None:
            require(key and len(key) <= 64)
            headers.update({"Idempotence-Key": key, "Content-Type": "application/json"})
            body = json.dumps(data, ensure_ascii=False).encode()
        with closing(HTTPSConnection("api.yookassa.ru", timeout=12)) as client:
            try:
                client.request("POST" if body else "GET", "/v3/" + endpoint, body, headers)
                result = client.getresponse()
                if result.status not in (200, 201):
                    raise PaymentError("provider_" + str(result.status))
                value = json.loads(result.read(512 * 1024))
                require(isinstance(value, dict))
                return value
            except (HTTPException, OSError, ValueError):
                raise PaymentError() from None


def configure(site, api):
    mode = os.getenv("DOPUSTIM_PAYMENT_MODE", "off")
    if mode == "off" or site.demo:
        return None
    if mode == "test":
        require(site.preview_host and site.client_access, "test_requires_private_preview")
    elif mode == "live":
        require(site.public_site and site.public_registration, "live_requires_storefront")
    else:
        raise ValueError("Invalid payment mode")
    shop = os.environ["YOOKASSA_SHOP_ID"].strip()
    key = os.environ["YOOKASSA_SECRET_KEY"].strip()
    require(shop == {"live": "1527627", "test": "1576248"}[mode] and
            key.startswith(mode + "_") and len(key) > 20, "wrong_store")
    vat = int(os.environ["DOPUSTIM_VAT_CODE"])
    require(vat in (1, 2, 7, 8, 11), "unsupported_vat")
    subjects = {k: os.environ["DOPUSTIM_" + k.upper() + "_SUBJECT"] for k in NAMES}
    require(all(v in ("service", "job", "commodity", "intellectual_activity") for v in subjects.values()),
            "invalid_receipt_subject")
    enabled = os.getenv("DOPUSTIM_CHECKOUT_OPEN") == "1"
    if enabled and mode == "live":
        offer = api["site_templates"](selling=True)[6]["/oferta"]
        require(os.getenv("DOPUSTIM_APPROVED_OFFER") == sha256(offer).hexdigest()
                and "Проект оферты" not in offer.decode(), "offer_not_published")
    provider = YooKassa(shop, key)
    if enabled:
        merchant = provider.call("me")
        require(str(merchant.get("account_id")) == shop and merchant.get("test") is (mode == "test")
                and merchant.get("status") == "enabled", "wrong_store")
        require(merchant.get("fiscalization_enabled") or (merchant.get("fiscalization") or {}).get("enabled"),
                "receipts_disabled")
    return Payments(site, api, mode, shop, vat, subjects, provider, enabled)


def _telegram_rubles(amount):
    return f"{int(amount):,} ₽".replace(",", " ")


def _telegram_line(row, deadline):
    kind = {"book": "Книга", "newspaper": "Газета"}[row["product"]]
    number = row["id"][:8]
    if not re.fullmatch(r"[a-f0-9]{8}", number):
        number = "—"
    due = time.strftime("%d.%m.%Y %H:%M", time.gmtime(deadline + 10800))
    return f"{kind} №{number} · {_telegram_rubles(row['amount'])}\nДо {due} МСК"


def telegram_order_line(row):
    """The book brief's creation time is set to the verified payment time in fulfil()."""
    paid = int(row["paid"])
    deadline = (paid + 86400 if row["product"] == "newspaper"
                else ((paid + 10800) // 86400 + 6) * 86400 - 10801)
    return _telegram_line(row, deadline)


def telegram_report(db, shop, text, stamp):
    """Read-only reports. The caller verifies the private chat and sender first."""
    ask = " ".join((text or "").casefold().replace("ё", "е").split()).strip(" ?!.,")
    if ask.startswith("/"):
        command = ask.split()[0].split("@", 1)[0]
    elif ask in ("заказы", "мои заказы", "покажи заказы", "какие заказы", "список заказов", "что в работе"):
        command = "/orders"
    elif ask in ("срочно", "срочные", "срочные заказы", "что срочно", "что горит", "что на сегодня",
                 "что нужно сделать сегодня", "что сдавать сегодня", "что просрочено"):
        command = "/urgent"
    elif ask in ("сегодня", "оплаты", "оплаты сегодня", "оплаты за сегодня", "заказы за сегодня",
                 "сколько оплат", "сколько оплат сегодня", "сколько заказов сегодня", "сколько за сегодня"):
        command = "/today"
    elif ask in ("статус", "сводка", "как дела", "есть у нас заказы", "сколько у нас заказов", "есть заказы", "есть ли заказы", "есть новые заказы",
                 "есть ли новые заказы", "сколько заказов", "сколько заказов в работе", "что по заказам"):
        command = "/status"
    else:
        command = "/help"
    if command not in ("/status", "/today", "/orders", "/urgent"):
        return ("«Допустим,» · Заказы\n\n/status — сводка по заказам\n/orders — ближайшие 10 заказов"
                "\n/urgent — просроченные и со сроком в ближайшие 24 часа"
                "\n/today — оплаты за сегодня по Москве\n/help — список команд")

    stamp = int(stamp)
    midnight = (stamp + 10800) // 86400 * 86400 - 10800
    params = dict(shop=shop, stamp=stamp, horizon=stamp + 86400, start=midnight, end=midnight + 86400)
    live = """s.shop=:shop AND s.mode='live' AND s.paid IS NOT NULL
              AND s.refund_started IS NULL AND s.refunded IS NULL
              AND s.product IN ('book','newspaper')"""
    # Match admin_work_queue, including the end of the fifth following Moscow calendar day.
    work = f"""WITH work AS (
        SELECT s.id,s.product,s.amount,
               CASE WHEN s.product='newspaper' THEN s.paid+86400
                    ELSE ((b.created+10800)/86400+6)*86400-10801 END AS deadline
        FROM sales s
        LEFT JOIN book_briefs b ON s.product='book' AND b.email=s.email AND b.id=s.id
        LEFT JOIN book_fulfillment f ON f.email=b.email AND f.id=b.id
        WHERE {live} AND s.state='processing'
          AND ((s.product='newspaper' AND s.payload IS NOT NULL)
            OR (b.id IS NOT NULL AND COALESCE(f.status,'new') IN ('new','in_progress')))
    ) """
    if command in ("/orders", "/urgent"):
        urgent = command == "/urgent"
        clause = "WHERE deadline<=:horizon" if urgent else ""
        rows = db.execute(work + f"""SELECT id,product,amount,deadline,count(*) OVER () AS total
                    FROM work {clause} ORDER BY deadline,id LIMIT 10""", params).fetchall()
        if not rows:
            return "На ближайшие 24 часа и просроченных заказов нет." if urgent else "В работе нет заказов."
        total = rows[0]["total"]
        lines = [("Просрочено или срок в ближайшие 24 часа" if urgent else "В работе") + f" · {total}"]
        for row in rows:
            mark = "Просрочено · " if row["deadline"] < stamp else ""
            lines.append(mark + _telegram_line(row, row["deadline"]))
        if total > len(rows):
            lines.append(f"Остальные заказы в кабинете · {total - len(rows)}")
        return "\n\n".join(lines)[:3500]

    today = f"""SELECT count(*) AS orders,coalesce(sum(s.amount),0) AS rubles
                FROM sales s WHERE {live} AND s.state IN ('paid','processing','delivered')
                AND s.paid>=:start AND s.paid<:end"""
    if command == "/today":
        report = db.execute(today, params).fetchone()
    else:
        report = db.execute(work + f""", payments AS ({today}), receipts AS (
            SELECT count(*) FILTER (WHERE coalesce(s.first_check,'pending')='pending') AS waiting,
                   count(*) FILTER (WHERE s.first_check='canceled') AS failed
            FROM sales s WHERE {live} AND s.state='paid'
        ), totals AS (
            SELECT count(*) AS active, count(*) FILTER (WHERE product='book') AS books,
                   count(*) FILTER (WHERE product='newspaper') AS papers,
                   count(*) FILTER (WHERE deadline BETWEEN :stamp AND :horizon) AS urgent,
                   count(*) FILTER (WHERE deadline<:stamp) AS overdue FROM work
        ) SELECT * FROM totals CROSS JOIN payments CROSS JOIN receipts""", params).fetchone()
    summary = f"Оплачено сегодня по Москве · {report['orders']} на {_telegram_rubles(report['rubles'])}"
    if command == "/today":
        return summary
    lines = [f"В работе · {report['active']}", f"Книги · {report['books']}   Газеты · {report['papers']}",
             f"Срок в ближайшие 24 часа · {report['urgent']}", f"Просрочено · {report['overdue']}", "", summary]
    if report["waiting"]:
        lines.append(f"Оплачены и ждут чека · {report['waiting']}")
    if report["failed"]:
        lines.append(f"Чек не зарегистрирован · {report['failed']}. Проверьте платежи в кабинете.")
    return "\n".join(lines)[:3500]


# Owner-only Telegram integration. No public webhook or third-party browser script.
# The token stays in a private file alongside (not inside) the customer database.
class OwnerTelegram:
    def __init__(self, sales):
        self.sales = sales
        self.secret = sales.site.database.with_suffix(".order-bot.json")
        self.owner = sales.site.proof("telegram-owner", sales.site.admin_email)
        self.config = None
        self.setup = None
        self.guard = threading.Lock()
        self.wake = threading.Event()
        self.failed_poll = False
        self.threads = [threading.Thread(target=job, name=name, daemon=True)
                        for job, name in ((self.delivery, "order-alerts"), (self.listen, "order-inbox"))]
        if self.secret.exists():
            try:
                cfg = json.loads(self.secret.read_bytes())
                with closing(sales.site.connect()) as db:
                    row = db.execute("SELECT binding FROM owner_bot WHERE singleton=1").fetchone()
                if (row and row[0] == cfg["binding"] and cfg["shop"] == sales.shop and cfg["owner"] == self.owner
                        and isinstance(cfg["chat"], int) and cfg["chat"] > 0 and self.valid(cfg["token"])
                        and re.fullmatch(r"[a-zA-Z0-9_]{5,32}", cfg["bot"])):
                    self.config = cfg
                else:
                    self.failed_poll = True
            except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
                self.failed_poll = True

    @staticmethod
    def valid(token):
        return isinstance(token, str) and re.fullmatch(r"[1-9][0-9]{4,15}:[A-Za-z0-9_-]{30,100}", token)

    @staticmethod
    def call(token, method, **body):
        # Do not log request paths, provider descriptions or response bodies.
        try:
            with closing(HTTPSConnection("api.telegram.org", timeout=10)) as client:
                client.request("POST", "/bot" + token + "/" + method, json.dumps(body).encode(),
                               {"Content-Type": "application/json"})
                result = client.getresponse()
                obj = json.loads(result.read(2048 * 1024))
                if result.status == 200 and obj.get("ok") is True:
                    return obj["result"]
                if result.status in (401, 404):
                    raise PaymentError("telegram_token", 400)
                if result.status == 403:
                    raise PaymentError("telegram_blocked", 409)
                if result.status in (409, 429):
                    raise PaymentError("telegram_busy", 429)
        except (HTTPException, OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
        raise PaymentError("telegram_unavailable", 503)

    @staticmethod
    def private(update):
        msg = update.get("message") or {}
        sender, chat = msg.get("from") or {}, msg.get("chat") or {}
        uid, text = sender.get("id"), msg.get("text")
        if (type(uid) is int and uid > 0 and sender.get("is_bot") is False
                and chat.get("type") == "private" and chat.get("id") == uid
                and isinstance(text, str) and not msg.get("forward_origin") and not msg.get("via_bot")):
            return uid, text
        return None, ""

    def send(self, cfg, text, *, buttons=False):
        if buttons:
            markup = {"keyboard": [[{"text": "Сводка"}, {"text": "Заказы"}],
                                   [{"text": "Сегодня"}, {"text": "Срочно"}]], "resize_keyboard": True}
        else:
            markup = {"inline_keyboard": [[{"text": "Открыть кабинет", "url": self.sales.site.origin + "/account"}]]}
        sent = self.call(cfg["token"], "sendMessage", chat_id=cfg["chat"], text=text,
                         protect_content=True, reply_markup=markup)
        require(isinstance(sent, dict) and sent.get("chat", {}).get("id") == cfg["chat"],
                "telegram_unavailable", 503)

    def status(self, db, session):
        cfg = self.config
        state = dict(connected=bool(cfg), bot=cfg["bot"] if cfg else "", pending=0, failed=self.failed_poll)
        if cfg:
            pending, failures = db.execute("""SELECT count(*), max(attempts) FROM owner_alerts
                WHERE binding=? AND sent IS NULL""", (cfg["binding"],)).fetchone()
            state.update(pending=pending, failed=self.failed_poll or bool(failures))
        elif self.setup and self.setup["session"] == session:
            state.update(bot=self.setup["bot"], link="https://t.me/" + self.setup["bot"] + "?start=" + self.setup["code"])
        return state

    def admin(self, db, session, body):
        require(isinstance(body, dict) and bool(session), "telegram_disabled", 403)
        if not self.guard.acquire(blocking=False):
            raise PaymentError("telegram_busy", 409)
        try:
            return self.configure(db, session, body)
        except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError):
            raise PaymentError("telegram_unavailable", 503) from None
        finally:
            self.guard.release()

    def configure(self, db, session, body):
        action = body.get("action")
        if self.setup and self.setup["expires"] <= now():
            self.setup = None
        if action == "status":
            return self.status(db, session)
        if action == "disconnect":
            with db:
                db.execute("DELETE FROM owner_bot")
                db.execute("DELETE FROM owner_alerts")
            self.config = self.setup = None
            self.failed_poll = False
            self.secret.unlink(missing_ok=True)
            self.wake.set()
            return self.status(db, session)
        require(not self.config, "telegram_busy", 409)
        if action == "begin":
            token = body.get("token")
            require(self.valid(token), "telegram_token", 400)
            bot = self.call(token, "getMe")
            require(bot.get("is_bot") and str(bot.get("id")) == token.split(":")[0]
                    and re.fullmatch(r"[A-Za-z0-9_]{5,32}", bot.get("username", "")), "telegram_token", 400)
            require(self.call(token, "getWebhookInfo").get("url") == "", "telegram_webhook", 409)
            self.setup = dict(token=token, bot=bot["username"], code=secrets.token_urlsafe(24),
                              session=session, expires=now()+600)
            return self.status(db, session)
        pending = self.setup
        require(action == "confirm" and pending and pending["session"] == session, "telegram_expired", 409)
        updates = self.call(pending["token"], "getUpdates", offset=-100, limit=100, timeout=0, allowed_updates=["message"])
        recipients = set()
        for update in updates:
            uid, text = self.private(update)
            if uid and text == "/start " + pending["code"]:
                recipients.add(uid)
        require(len(recipients) == 1, "telegram_wait", 409)
        require(pending["expires"] > now(), "telegram_expired", 409)
        cfg = dict(token=pending["token"], bot=pending["bot"], chat=recipients.pop(),
                   binding=secrets.token_hex(16), shop=self.sales.shop, owner=self.owner)
        self.send(cfg, "«Допустим,» · Проверка связи\nЗдесь будут уведомления об оплаченных заказах. "
                  "Нажмите «Сводка» или напишите /help.", buttons=True)
        with tempfile.TemporaryDirectory(dir=self.secret.parent) as stage:
            with tempfile.NamedTemporaryFile(dir=stage, delete=False) as handle:
                handle.write(json.dumps(cfg).encode())
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(handle.name, self.secret)
        with db:
            db.execute("DELETE FROM owner_alerts")
            db.execute("INSERT OR REPLACE INTO owner_bot VALUES(1,?,?)",
                       (cfg["binding"], max(u["update_id"] for u in updates)+1))
        self.config = cfg
        self.setup = None
        self.failed_poll = False
        self.wake.set()
        return self.status(db, session)

    def deliver_one(self, db, cfg):
        job = db.execute("""SELECT s.id,s.product,s.paid,s.amount,s.state,s.refund_started,s.refunded,a.attempts
            FROM owner_alerts a JOIN sales s ON s.id=a.sale
            WHERE a.binding=? AND a.sent IS NULL AND a.due<=? AND s.shop=? AND s.mode='live'
            ORDER BY a.due LIMIT 1""", (cfg["binding"], now(), self.sales.shop)).fetchone()
        if not job:
            return False
        key = job["id"], cfg["binding"]
        if job["state"] != "processing" or job["refund_started"] or job["refunded"]:
            with db:
                db.execute("DELETE FROM owner_alerts WHERE sale=? AND binding=?", key)
            return True
        if self.config is not cfg:
            return False
        try:
            self.send(cfg, "Новый оплаченный заказ\n\n" + telegram_order_line(job))
        except PaymentError as error:
            delay = 60 if error.code == "telegram_busy" else min(1800, 10 * 2**min(8,job["attempts"]))
            with db:
                db.execute("""UPDATE owner_alerts SET due=?, attempts=attempts+1
                    WHERE sale=? AND binding=?""", (now()+delay, *key))
            return False
        with db:
            db.execute("UPDATE owner_alerts SET sent=? WHERE sale=? AND binding=?", (now(), *key))
        return True

    def delivery(self):
        with closing(self.sales.site.connect()) as db:
            while not self.sales.stop.is_set():
                self.wake.clear()
                if self.setup and self.setup["expires"] <= now():
                    with self.guard:
                        if self.setup and self.setup["expires"] <= now():
                            self.setup = None
                cfg = self.config
                try:
                    if cfg and self.deliver_one(db, cfg):
                        self.sales.stop.wait(1)
                        continue
                except (sqlite3.Error, KeyError, ValueError, TypeError):
                    db.rollback()
                    print("Order alert queue unavailable", file=sys.stderr, flush=True)
                self.wake.wait(2)

    def receive(self, db, cfg):
        row = db.execute("SELECT cursor FROM owner_bot WHERE binding=?", (cfg["binding"],)).fetchone()
        if not row:
            return
        updates = self.call(cfg["token"], "getUpdates", offset=row[0], limit=50, timeout=5,
                            allowed_updates=["message"])
        for update in updates:
            if self.config is not cfg or self.sales.stop.is_set():
                return
            uid, text = self.private(update)
            if uid == cfg["chat"] and not text.startswith("/start "):
                reply = telegram_report(db, self.sales.shop, text, now())
                if self.config is not cfg:
                    return
                self.send(cfg, reply, buttons=True)
            with db:
                db.execute("UPDATE owner_bot SET cursor=? WHERE binding=?", (update["update_id"]+1, cfg["binding"]))

    def listen(self):
        with closing(self.sales.site.connect()) as db:
            while not self.sales.stop.is_set():
                cfg = self.config
                if not cfg:
                    self.sales.stop.wait(1)
                    continue
                try:
                    self.receive(db, cfg)
                    if self.config is cfg:
                        self.failed_poll = False
                except (PaymentError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError):
                    db.rollback()
                    if self.config is cfg:
                        self.failed_poll = True
                    self.sales.stop.wait(15)


class Payments:
    def __init__(self, site, api, mode, shop, vat, subjects, provider, enabled):
        self.site, self.api, self.mode, self.shop = site, api, mode, shop
        self.vat, self.subjects, self.provider, self.enabled = vat, subjects, provider, enabled
        self.lock = threading.Lock()
        self.busy = set()
        self.wake, self.stop = threading.Event(), threading.Event()
        self.mail_thread = threading.Thread(target=self.retry_mail, name="newspaper-mail", daemon=True)
        self.thread = threading.Thread(target=self.worker, name="payment-queue", daemon=True)
        with closing(site.connect()) as db:
            db.executescript(SCHEMA)
        self.telegram = (OwnerTelegram(self) if mode == "live" and site.public_site
                         and not site.demo and site.admin_keys else None)

    def start(self):
        self.thread.start()
        self.mail_thread.start()
        if self.telegram:
            for thread in self.telegram.threads:
                thread.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        self.thread.join(3)
        self.mail_thread.join(3)
        if self.telegram:
            self.telegram.wake.set()
            for thread in self.telegram.threads:
                thread.join(2)

    def get(self, db, identifier, owner=None):
        require(isinstance(identifier, str) and self.api["ORDER_ID"].fullmatch(identifier), "payment_missing", 404)
        row = db.execute("SELECT * FROM sales WHERE id=? AND shop=? AND mode=?",
                         (identifier, self.shop, self.mode)).fetchone()
        require(row and (owner is None or owner == row["email"]), "payment_missing", 404)
        return row

    def change(self, db, row, **fields):
        with db:
            db.execute("UPDATE sales SET " + ",".join(k + "=?" for k in fields) + " WHERE id=?",
                       (*fields.values(), row["id"]))
            # Only a verified payment with its prepayment receipt can enter fulfilment.
            # Commit the alert with the order. The sender does no network I/O here.
            if self.telegram and self.telegram.config and fields.get("state") == "processing" and row["state"] == "paid":
                db.execute("""INSERT OR IGNORE INTO owner_alerts(sale,binding,due)
                    SELECT s.id,b.binding,? FROM sales s CROSS JOIN owner_bot b
                    WHERE s.id=? AND s.shop=? AND s.mode='live' AND s.first_check='succeeded'
                      AND s.paid IS NOT NULL AND s.refund_started IS NULL AND s.refunded IS NULL""",
                    (now(),row["id"],self.shop))
                self.telegram.wake.set()

    def validate(self, body):
        api = self.api
        product = body.get("product")
        require(isinstance(product, str) and product in NAMES and isinstance(body.get("id"), str)
                and api["ORDER_ID"].fullmatch(body["id"]), "payment_input", 400)
        require(set(body) == {"owner","product","id","data","offer","declaration"} and isinstance(body["data"], dict),
                "payment_input", 400)
        data = body["data"]
        if product == "book":
            require(set(data) == {"answers","files"}, "book_answers", 400)
            _, answers = api["validate_book_brief"]({"id":body["id"], "answers":data["answers"]})
            files = api["book_source_files"](data["files"])
            api["scan_book_sources"](self.site.clamd_socket, files)
            require(all(set(item) == {"name", "content"} for item in data["files"]), "book_files", 400)
            data = {"answers": answers, "files": data["files"]}
        else:
            require({"input","photos"} <= data.keys() <= {"input","photos","crossword","pairs"} and isinstance(data["input"], dict)
                    and isinstance(data["photos"], list) and len(data["photos"]) <= 6, "order", 400)
            info = data["input"]
            require({"subject","occasionType","answers","edition"} <= set(info) <=
                    {"subject","occasionType","answers","edition","summarySlots"} and
                    len(json.dumps(info).encode()) <= 256 * 1024, "order", 400)
            require(isinstance(info["edition"], str) and info["edition"] in EDITORIAL_VOICES, "order", 400)
            questionnaire_input(info)  # Validate the manuscript without generating any copy.
            slots = info.get("summarySlots", {})
            require(isinstance(slots, dict) and slots.keys() <= {"hobbies","milestones","sayings","habits"},
                    "order", 400)
            for key, positions in slots.items():
                require(key in info["answers"] and isinstance(positions, list) and len(positions) <= 10
                        and all(type(i) is int and 0 <= i < len(info["answers"].get("people","").splitlines())
                                for i in positions) and positions == sorted(set(positions)), "order", 400)
            if "crossword" in data:
                api["checked_crossword"](data["crossword"])
            if "pairs" in data:
                require("crossword" in data and api["make_crossword"](data["pairs"]) == data["crossword"],
                        "crossword_input", 400)
            require(all(isinstance(f,dict) and isinstance(f.get("question"),str)
                        and f["question"] in QUESTION_LIMITS for f in data["photos"]), "paper_photo", 400)
            files = [api["paper_source"](photo, index) for index, photo in enumerate(data["photos"])]
            require(sum(len(file[2]) for file in files) <= 60*1024*1024, "paper_size", 400)
            api["scan_book_sources"](self.site.clamd_socket, files)
        return json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",",":"))

    def checkout(self, handler, db, email):
        require(self.enabled, "intake_closed", 403)
        declaration = handler.require_declaration(db, email)
        with handler.upload_slot():
            body = handler.body(82 * 1024 * 1024)
            require(body.get("owner") == email, "account_changed")
            try:
                json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
            except (UnicodeError, ValueError, RecursionError):
                raise PaymentError("payment_input", 400) from None
            pages = self.site.legal_pages
            offer = pages["/oferta"]
            require(body.get("declaration") == [declaration["terms"], declaration["materials"]],
                    "legal_version")
            version = sha256(offer).hexdigest()
            require(body.get("offer") == version, "offer_updated")
            payload = self.validate(body)
            product, identifier = body["product"], body["id"]
            amount = self.api[product.upper() + "_PRICE_RUB"]
            fingerprint = sha256(json.dumps(body["data"], sort_keys=True).encode()).hexdigest()
            with db:
                db.execute("BEGIN IMMEDIATE")
                if db.execute("SELECT 1 FROM sales WHERE id=?", (identifier,)).fetchone():
                    row = self.get(db, identifier, email)
                    require(row["fingerprint"] == fingerprint and product == row["product"]
                            and row["offer"] == version, "payment_conflict")
                else:
                    require(not db.execute("SELECT 1 FROM orders WHERE email=? AND id=? UNION ALL "
                                           "SELECT 1 FROM book_briefs WHERE email=? AND id=?",
                                           (email, identifier, email, identifier)).fetchone(), "payment_conflict")
                    count, pending, reserved = db.execute("""SELECT count(*), count(*) FILTER (WHERE state!='processing'),
                        coalesce(sum(length(CAST(payload AS BLOB))),0)
                        FROM sales WHERE email=? AND payload IS NOT NULL""", (email,)).fetchone()
                    require(pending < 3, "pending_limit", 429)
                    handler.reserve_order_space(db, email, reserved + len(payload.encode()), pending=count)
                    db.execute("INSERT OR IGNORE INTO sale_offers VALUES (?,?)", (version, offer))
                    handler.bind_declaration(db, email, product, identifier)
                    db.execute("""INSERT INTO sales(id,email,shop,mode,product,amount,vat,subject,offer,fingerprint,
                               created,payload,due) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                               (identifier,email,self.shop,self.mode,product,amount,self.vat,self.subjects[product],
                                version,fingerprint,now(),payload,now()+30))
                    for path, html in pages.items():
                        if path == "/oferta":
                            continue
                        digest = sha256(html).hexdigest()
                        db.execute("INSERT OR IGNORE INTO legal_documents VALUES (?,?,?)", (digest, path, html))
                        db.execute("INSERT INTO sale_policies VALUES (?,?,?)", (identifier, path, digest))
        self.step(db, identifier, creating=True)
        return self.summary(self.get(db, identifier, email))

    def summary(self, row, admin=False):
        result = {k:row[k] for k in ("id","product","amount","state","created","paid","delivered",
                                     "first_check","close_check","refund_check","refunded")}
        result["needs_help"] = bool(row["error"] and row["due"] is None)
        if admin:
            result.update({k:row[k] for k in ("email","provider_id","error","refund_id")})
        elif row["state"] == "pending":
            result["redirect"] = row["redirect"]
        return result

    def listing(self, db, email=None, page=0, query="", state=""):
        require(type(page) == int and 0 <= page <= 10000, "payment_input", 400)
        clause, args = "AND email=?" if email else "", [email] if email else []
        if not email:
            require(isinstance(query,str) and len(query)<=254 and
                    state in ("","pending","processing","delivered","canceled","review","refunded"),
                    "payment_input",400)
            if query.strip():
                clause += " AND (instr(id,?) OR instr(email,?) OR instr(lower(provider_id),?))"
                args.extend([query.strip().lower()]*3)
            if state:
                clause += {"pending":" AND state IN ('creating','pending')",
                           "processing":" AND state IN ('paid','processing')",
                           "delivered":" AND state='delivered'",
                           "canceled":" AND state='canceled'",
                           "review":" AND (state='review' OR error IS NOT NULL)",
                           "refunded":" AND state IN ('refund_pending','refunded')"}[state]
        limit = 100 if email else 30
        rows = db.execute(f"""SELECT id,email,product,amount,state,created,paid,delivered,first_check,
          close_check,refund_check,refunded,redirect,provider_id,error,refund_id,due FROM sales
          WHERE shop=? AND mode=? {clause} ORDER BY created DESC,id DESC LIMIT ? OFFSET ?""",
          (self.shop,self.mode,*args,limit+1,page*limit)).fetchall()
        items = []
        for row in rows[:limit]:
            item = self.summary(row, not email)
            if row["state"] == "delivered":
                access = db.execute("""SELECT expires FROM result_windows
                                       WHERE product=? AND email=? AND id=?""",
                                    (row["product"], row["email"], row["id"])).fetchone()
                if access:
                    item["expires"] = access["expires"]
                if not self.api["result_valid"](db, row["product"], row["email"], row["id"]):
                    item["expired"] = True
                    items.append(item)
                    continue
            if row["product"] == "newspaper" and row["state"] == "delivered":
                gift = db.execute("SELECT expires,revoked,generation FROM newspaper_gifts WHERE email=? AND id=?",
                                  (row["email"],row["id"])).fetchone()
                if gift and not gift["revoked"] and gift["expires"] > now():
                    item["gift"] = self.site.gift_url(row["id"], gift["generation"])
                if gift and not email:
                    item["link_version"] = gift["generation"]
                    item["link_revoked"] = bool(gift["revoked"])
                delivery = self.mail_status(db, row)
                if delivery:
                    item["mail"] = delivery if not email else {"state":delivery["state"]}
            items.append(item)
        return {"payments":items,"more":len(rows)>limit}

    @staticmethod
    def mail_status(db, row):
        mail = db.execute("""SELECT state,updated,next_try,manual_at,revision FROM newspaper_mail_delivery
                             WHERE email=? AND id=?""", (row["email"],row["id"])).fetchone()
        if not mail:
            return None
        state = mail["state"]
        if state == "sending" and mail["updated"] < now()-900:
            # A crash during handoff cannot safely be treated as an SMTP rejection.
            state = "uncertain"
        return dict(state=state, updated=mail["updated"], next_try=mail["next_try"], revision=mail["revision"],
                    can_resend=state in ("sent","failed","uncertain") and mail["manual_at"] <= now()-60)

    def resend(self, db, body):
        require(set(body)-{"revision"}=={"id","state","updated","confirm"} and body["confirm"] is True
                and type(body.get("revision", 0)) is int,
                "mail_confirmation",400)
        return self.send_again(db,body["id"],body)

    def send_again(self, db, identifier, manual=None):
        # A retry cannot create a payment or change its financial state. Use the
        # saved recipient only and claim the delivery before releasing the DB lock.
        with self.lock:
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = self.get(db,identifier)
                require(identifier not in self.busy and row["product"]=="newspaper"
                        and row["state"]=="delivered" and not row["refund_started"], "mail_busy")
                require(self.api["result_valid"](db, "newspaper", row["email"], identifier), "mail_missing",404)
                mail = self.mail_status(db,row)
                require(mail, "mail_missing",404)
                stamp = now()
                if manual:
                    require(mail["can_resend"] and manual.get("revision", 0)==mail["revision"]
                            and manual["state"]==mail["state"]
                            and manual["updated"]==mail["updated"], "mail_busy")
                    db.execute("""UPDATE newspaper_mail_delivery SET attempts=0,manual_at=?
                                  WHERE id=? AND email=?""",(stamp,identifier,row["email"]))
                else:
                    require(mail["state"]=="retry" and mail["next_try"]<=stamp, "mail_busy")
                db.execute("""UPDATE newspaper_mail_delivery SET state='sending',updated=?,next_try=0
                              WHERE id=? AND email=?""",(stamp,identifier,row["email"]))
            self.busy.add(identifier)
        try:
            self.api["deliver_newspaper"](self.site,db,row["email"],identifier,paid=True)
            return self.mail_status(db,row)
        finally:
            with self.lock:
                self.busy.discard(identifier)

    def retry_mail(self):
        with closing(self.site.connect()) as db:
            while not self.stop.is_set():
                try:
                    jobs = db.execute("""SELECT m.id FROM newspaper_mail_delivery m JOIN sales s
                                      ON s.id=m.id AND s.email=m.email
                                      WHERE m.state='retry' AND m.next_try<=? AND s.shop=? AND s.mode=?
                                      AND s.state='delivered' AND s.product='newspaper' AND s.refund_started IS NULL
                                      ORDER BY m.next_try LIMIT 10""",(now(),self.shop,self.mode)).fetchall()
                    for job in jobs:
                        if self.stop.is_set():
                            return
                        try:
                            self.send_again(db,job["id"])
                        except PaymentError:
                            pass  # Concurrent refund, delivery or reconciliation.
                except sqlite3.Error:
                    db.rollback()
                    print("Mail queue unavailable", file=sys.stderr, flush=True)
                self.stop.wait(2)

    def accepted_offer(self, db, email, identifier):
        row = self.get(db, identifier, email)
        return db.execute("SELECT html FROM sale_offers WHERE hash=?", (row["offer"],)).fetchone()[0]

    def notify(self, db, body):
        # Untrusted webhooks never mutate accounting or trigger fulfilment directly.
        event, obj = body.get("event"), body.get("object")
        if not isinstance(obj, dict) or not isinstance(obj.get("id"), str):
            raise PaymentError("notification", 400)
        if event not in ("payment.succeeded", "payment.canceled", "refund.succeeded"):
            return
        if event == "refund.succeeded" and isinstance(obj.get("payment_id"),str):
            with db:
                db.execute("""UPDATE sales SET due=? WHERE provider_id=? AND shop=? AND mode=?
                           AND state IN ('paid','processing','delivered') AND error IS NULL""",
                           (now(),obj["payment_id"],self.shop,self.mode))
        field = "refund_id" if event == "refund.succeeded" else "provider_id"
        with db:
            db.execute(f"""UPDATE sales SET due=? WHERE {field}=? AND shop=? AND mode=?
                          AND state IN ('pending','refund_pending') AND due>?""",
                       (now(),obj["id"],self.shop,self.mode,now()))
        self.wake.set()

    def verified(self, row, obj):
        require(isinstance(obj, dict) and isinstance(obj.get("metadata"), dict)
                and isinstance(obj.get("recipient"), dict))
        require(isinstance(obj.get("id"), str) and ID.fullmatch(obj["id"]) and
                (not row["provider_id"] or row["provider_id"] == obj["id"]) and
                obj.get("amount") == money(row) and obj.get("test") is (self.mode != "live") and
                obj["metadata"].get("order_id") == row["id"] and
                str(obj["recipient"].get("account_id")) == self.shop)
        status = obj.get("status")
        require(status in ("pending","succeeded","canceled"))
        if status == "succeeded":
            require(obj.get("paid") is True)
        return status

    def sync(self, db, row):
        pid = row["provider_id"]
        if not pid:
            require(now() - row["created"] < RETRY_LIMIT, "manual_reconciliation")
            obj = self.provider.call("payments", creation(row,self.site.origin), "pay-" + row["id"])
        else:
            obj = self.provider.call("payments/" + pid)
        status = self.verified(row, obj)
        fields = dict(provider_id=obj["id"], error=None, attempts=0)
        if status == "pending":
            redirect = (obj.get("confirmation") or {}).get("confirmation_url") or row["redirect"]
            if redirect:
                url = urlsplit(redirect)
                require(url.scheme == "https" and url.hostname in ("yoomoney.ru","yookassa.ru")
                        and not url.username and not url.password and url.port in (None,443))
            fields.update(state="pending", redirect=redirect, due=now() + (12 if now()-row["created"]<180 else 90))
        elif status == "canceled":
            fields.update(state="canceled", redirect=None, payload=None, due=None)
        else:
            fields.update(state="paid", paid=capture_time(obj, row["created"]), first_check=obj.get("receipt_registration","pending"),
                          redirect=None, due=now())
        self.change(db,row,**fields)
        self.wake.set()

    def refresh_payment(self, db, row):
        obj = self.provider.call("payments/" + row["provider_id"])
        require(self.verified(row, obj) == "succeeded")
        returned = obj.get("refunded_amount")
        if returned and returned.get("value") != "0.00":
            complete = returned == money(row)
            self.change(db, row, state="refunded" if complete else "review", due=None,
                        refunded=now() if complete else None, payload=None if complete else row["payload"],
                        error="external_refund_check_receipt")
            return False
        status = obj.get("receipt_registration", "pending")
        require(status in ("pending", "succeeded", "canceled"))
        if status != "succeeded":
            pending = status == "pending"
            self.change(db, row, first_check=status, error=None if pending else "first_receipt_canceled",
                        due=now()+15 if pending else None)
            return False
        if status != row["first_check"]:
            self.change(db, row, first_check=status, error=None)
        return True

    def fulfil(self, db, row):
        # Keep the original questionnaire, files and puzzle in the private sale.
        # Only an actual delivery can create a customer order and a final receipt.
        if row["product"] == "newspaper":
            self.change(db, row, state="processing", due=None, attempts=0, error=None)
            return
        data = json.loads(row["payload"])
        owner, identifier = row["email"], row["id"]
        if row["product"] == "book":
            answers = data["answers"]
            files = self.api["book_source_files"](data["files"])
            with db:
                db.execute("INSERT INTO book_briefs(email,id,hero,created,answers) VALUES (?,?,?,?,?)",
                           (owner, identifier, self.api["book_hero"](answers), row["paid"], json.dumps(answers, ensure_ascii=False)))
                db.executemany("INSERT INTO book_sources VALUES (?,?,?,?,?,?)",
                               ((owner, identifier, i, *file) for i, file in enumerate(files)))
                self.change(db, row, state="processing", payload=None, due=None, attempts=0, error=None)
            return

    def paper_queue(self, db, body):
        page, query = body.get("page", 0), body.get("query", "")
        require(type(page) is int and 0 <= page <= 10000 and isinstance(query,str)
                and len(query) <= 254, "admin_query", 400)
        rows = db.execute("""SELECT id,email,paid FROM sales WHERE shop=? AND mode=?
            AND product='newspaper' AND state='processing' AND payload IS NOT NULL
            AND (instr(email,?) OR instr(id,?)) ORDER BY paid,id LIMIT 21 OFFSET ?""",
            (self.shop,self.mode,query.strip().lower(),query.strip().lower(),page*20)).fetchall()
        return dict(items=[dict(r) for r in rows[:20]], more=len(rows)>20)

    def paper_materials(self, db, body):
        row = self.get(db, body.get("id"))
        require(row["product"] == "newspaper" and row["state"] == "processing"
                and row["payload"] and not row["refund_started"], "admin_record", 404)
        return row, json.loads(row["payload"])

    def checked_paper(self, body, title, theme, crossword):
        snapshot = dict(id=body["id"], title=title, theme=theme, pdf=body["pdf"], pages=body["pages"])
        if crossword:
            snapshot["crossword"] = crossword
        _, title, theme, content = self.api["validate_snapshot"](snapshot)
        size = len(content.encode())
        require(size <= self.api["ORDER_LIMIT"], "order", 400)
        pdf = self.api["book_upload"](body["pdf"], 12*1024*1024, "book_pdf")
        require(re.match(rb"%PDF-[12]\.\d", pdf) and pdf.rstrip().endswith(b"%%EOF"), "book_pdf", 400)
        self.api["scan_book_sources"](self.site.clamd_socket, [("newspaper.pdf","application/pdf",pdf)])
        return title, theme, content, size

    def publish_paper(self, db, body, reserve):
        require(set(body) == {"id","pdf","pages","confirm"} and body["confirm"] is True, "order", 400)
        identifier = body["id"]
        row, data = self.paper_materials(db, body)
        require(row["first_check"] == "succeeded", "payment_blocked")
        info = data["input"]
        title = str(info["answers"].get("name") or "").strip()[:160] or "Подарочная газета"
        crossword = data.get("crossword")
        del data
        title, theme, content, size = self.checked_paper(body, title, info["edition"], crossword)
        with self.lock:
            require(identifier not in self.busy, "payment_busy")
            self.busy.add(identifier)
        try:
            row = self.get(db,identifier)
            require(row["state"]=="processing" and not row["refund_started"], "payment_blocked")
            require(self.refresh_payment(db,row), "payment_blocked")
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = self.get(db,identifier)
                require(row["state"]=="processing" and row["payload"] and not row["refund_started"]
                        and row["first_check"]=="succeeded", "payment_blocked")
                owner, stamp = row["email"], now()
                reserve(db,owner,size)
                db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)",(owner,identifier,title,theme,stamp,content))
                db.execute("INSERT INTO newspaper_mail_delivery(email,id,state,updated) VALUES (?,?,'sending',?)",
                           (owner,identifier,stamp))
                self.api["place_result"](db, "newspaper", owner, identifier, stamp)
                expires = self.api["result_deadline"](stamp)
                db.execute("INSERT INTO newspaper_gifts(email,id,expires) VALUES (?,?,?)",(owner,identifier,expires))
                db.execute("""UPDATE sales SET state='delivered',delivered=?,payload=NULL,due=?,error=NULL,
                              attempts=0 WHERE id=?""",(stamp,stamp,identifier))
            self.api["deliver_newspaper"](self.site,db,owner,identifier,paid=True)
            return self.mail_status(db,row)
        finally:
            with self.lock:
                self.busy.discard(identifier)
            self.wake.set()

    def replace_gift_link(self, db, body):
        require(set(body)=={"id","version","confirm"} and body["confirm"] is True
                and type(body["version"]) is int and 0 <= body["version"] < 2**31, "admin_query",400)
        with db:
            db.execute("BEGIN IMMEDIATE")
            row = self.get(db, body["id"])
            require(row["product"] == "newspaper" and row["state"] == "delivered"
                    and not row["refund_started"]
                    and self.api["result_valid"](db, "newspaper", row["email"], row["id"]), "payment_blocked")
            require(db.execute("""UPDATE newspaper_gifts SET revoked=0,generation=generation+1
                                  WHERE email=? AND id=? AND revoked=1 AND generation=? AND expires>?""",
                               (row["email"],row["id"],body["version"],now())).rowcount,"payment_blocked")
        return {}

    def paper_revision(self, db, email, identifier):
        # A paid manual issue has a gift record even after revocation.
        row = db.execute("""SELECT m.revision,m.revised_at,m.creative_used_at,g.revoked,g.expires
            FROM newspaper_mail_delivery m JOIN newspaper_gifts g USING(email,id)
            JOIN sales s USING(email,id) WHERE s.shop=? AND s.mode=? AND s.email=? AND s.id=?
            AND s.product='newspaper' AND s.state='delivered' AND s.delivered IS NOT NULL
            AND s.paid IS NOT NULL AND s.first_check='succeeded' AND s.refund_started IS NULL
            AND s.refunded IS NULL AND s.error IS NULL""", (self.shop,self.mode,email,identifier)).fetchone()
        if not row or row["expires"] <= now() or not self.api["result_valid"](db,"newspaper",email,identifier):
            return None
        return dict(revision=row["revision"], revised_at=row["revised_at"], creative_used_at=row["creative_used_at"],
                    gift=not row["revoked"])

    def correct_paper(self, db, body, reserve):
        require(set(body) == {"id","pdf","pages","confirm","revision","gift","kind"}
                and body["confirm"] is True and type(body["revision"]) is int and body["revision"] >= 0
                and type(body["gift"]) is bool and body["kind"] in ("creative","error"), "order", 400)
        identifier = body["id"]
        row = self.get(db, identifier)
        owner = row["email"]

        def verify():
            state = self.paper_revision(db, owner, identifier)
            require(state, "correction_unavailable")
            require(state["revision"] == body["revision"] and state["gift"] == body["gift"], "correction_stale")
            require(body["kind"] != "creative" or not state["creative_used_at"], "creative_used")
            require(self.mail_status(db, row)["state"] != "sending", "mail_busy")

        with db:
            db.execute("BEGIN")
            verify()
            issue = db.execute("""SELECT title,theme,json_extract(content,'$.crossword') AS crossword,
                json_extract(content,'$.pdf') = ? AS identical FROM orders WHERE email=? AND id=?""",
                (body["pdf"] if isinstance(body["pdf"], str) else "", owner, identifier)).fetchone()
            require(issue, "admin_record", 404)
            require(not issue["identical"], "correction_identical")
        crossword = json.loads(issue["crossword"]) if issue["crossword"] else None
        _, _, content, size = self.checked_paper(body, issue["title"], issue["theme"], crossword)
        # No financial operations or new deadlines. The second version check
        # and the mail claim commit together, even across simultaneous uploads.
        with self.lock:
            require(identifier not in self.busy, "payment_busy")
            self.busy.add(identifier)
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                verify()
                reserve(db,owner,size,replacing=identifier)
                stamp = now()
                db.execute("UPDATE orders SET content=? WHERE email=? AND id=?", (content,owner,identifier))
                db.execute("""UPDATE newspaper_mail_delivery SET revision=revision+1,revised_at=?,
                    creative_used_at=CASE WHEN ?='creative' THEN ? ELSE creative_used_at END,
                    state='sending',updated=?,attempts=0,next_try=0,manual_at=0 WHERE email=? AND id=?""",
                    (stamp,body["kind"],stamp,stamp,owner,identifier))
            self.api["deliver_newspaper"](self.site,db,owner,identifier,paid=True)
            return self.mail_status(db,row)
        finally:
            with self.lock:
                self.busy.discard(identifier)

    def revoke_gift(self, db, body):
        require(set(body)=={"id","confirm"} and body["confirm"] is True, "admin_query",400)
        with db:
            db.execute("BEGIN IMMEDIATE")
            row = self.get(db, body["id"])
            require(db.execute("UPDATE newspaper_gifts SET revoked=1 WHERE email=? AND id=?",
                               (row["email"],row["id"])).rowcount, "admin_record",404)
        return {}

    def book_update(self, db, email, identifier, ready, gift_url):
        # Runs in the same transaction as the editor's publication.
        sale = db.execute("SELECT state FROM sales WHERE email=? AND id=? AND product='book'",
                          (email, identifier)).fetchone()
        if sale:
            require(sale["state"] in ("processing", "delivered"), "payment_blocked")
            require(not ready or gift_url, "book_gift_url", 400)
            if ready and sale["state"] == "processing":
                db.execute("UPDATE sales SET state='delivered', delivered=?, due=? WHERE id=?",
                           (now(), now(), identifier))
                self.wake.set()

    def queue_refund(self, db, body):
        with self.lock:
            identifier = body.get("id")
            require(isinstance(identifier, str) and identifier and identifier == body.get("confirm"), "refund_confirmation")
            require(identifier not in self.busy, "payment_busy")
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = self.get(db, identifier)
                require(row["state"] in ("paid","processing","delivered") and not row["refund_started"]
                        and row["first_check"] == "succeeded"
                        and (not row["delivered"] or row["close_check"] == "succeeded")
                        and row["amount"] == body.get("amount"), "refund_unavailable")
                self.change(db, row, state="refund_pending", due=now(), refund_started=now(),
                            error=None, attempts=0)
        self.wake.set()
        return {"ok": True}

    def fiscal(self, db, row, refund):
        field = "refund" if refund else "close"
        endpoint = "refunds" if refund else "receipts"
        reference = row[field+"_id"]
        if reference:
            obj = self.provider.call(endpoint + "/" + reference)
        else:
            # Reuse the same refund request if its response was lost after the debit.
            # A second lookup of the payment could mistake our refund for an external one.
            if not (refund and row["attempts"]) and not self.refresh_payment(db, row):
                return
            started = row[field+"_started"]
            if not started:
                started = now()
                self.change(db, row, **{field+"_started": started})
            require(now() - started < RETRY_LIMIT, "manual_reconciliation")
            data = {"payment_id":row["provider_id"]}
            if refund:
                data.update(amount=money(row), receipt=receipt(row, bool(row["delivered"])))
            else:
                data.update(receipt(row, True), type="payment", send=True,
                            settlements=[{"type":"prepayment", "amount":money(row)}])
            obj = self.provider.call(endpoint, data, field+"-"+row["id"])
        require(isinstance(obj.get("id"),str) and ID.fullmatch(obj["id"])
                and (not reference or obj["id"] == reference)
                and obj.get("payment_id") == row["provider_id"])
        status = obj.get("status")
        require(status in ("pending","succeeded","canceled"))
        fields = {field+"_id":obj["id"], "attempts":0, "error":None, "due":None}
        if refund:
            require(obj.get("amount") == money(row))
            if status == "succeeded":
                fields.update(state="refunded", refunded=row["refunded"] or now(), payload=None)
                status = obj.get("receipt_registration", "pending")
        fields[field+"_check"] = status
        if status == "pending":
            fields["due"] = now()+30
        elif status != "succeeded":
            fields["error"] = field+"_canceled"
        self.change(db,row,**fields)

    def step(self, db, identifier, creating=False):
        with self.lock:
            if identifier in self.busy:
                return
            self.busy.add(identifier)
        try:
            row = self.get(db, identifier)
            state = row["state"]
            if row["due"] is None or (creating and state != "creating"):
                return
            if row["due"] > now() and (not creating or row["attempts"]):
                return
            if state in ("creating","pending"):
                self.sync(db,row)
            elif state in ("refund_pending","refunded"):
                self.fiscal(db,row,True)
            elif state == "delivered" and row["close_check"] != "succeeded":
                self.fiscal(db,row,False)
            elif self.refresh_payment(db,row):
                if state == "paid":
                    self.fulfil(db,row)
                else:
                    self.change(db,row,due=None,error=None)
        except Exception as exc:
            db.rollback()
            code = exc.code if isinstance(exc, PaymentError) else "internal"
            print("Payment job", identifier, code, type(exc).__name__, file=sys.stderr, flush=True)
            row = self.get(db, identifier)
            attempts = row["attempts"] + 1
            manual = (code in ("payment_mismatch","manual_reconciliation") or
                      (code.startswith("provider_4") and code != "provider_429") or
                      (code == "internal" and attempts >= 4))
            self.change(db,row,error=code,attempts=attempts,
                        due=None if manual else now()+min(600, 5*2**min(7,attempts)))
        finally:
            with self.lock:
                self.busy.discard(identifier)

    def worker(self):
        with closing(self.site.connect()) as db:
            while not self.stop.is_set():
                self.wake.clear()
                try:
                    jobs = db.execute("""SELECT id FROM sales WHERE mode=? AND shop=? AND due<=?
                                         ORDER BY due LIMIT 10""", (self.mode,self.shop,now())).fetchall()
                    for job in jobs:
                        if self.stop.is_set():
                            return
                        self.step(db,job["id"])
                    if len(jobs) == 10:
                        self.wake.set()
                except sqlite3.Error:
                    db.rollback()
                    print("Payment database unavailable", file=sys.stderr, flush=True)
                self.wake.wait(2)
