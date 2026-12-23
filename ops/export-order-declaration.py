"""Export the two recorded choices for a single order from a read-only database."""
import argparse
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
import os
from pathlib import Path
import sqlite3
from zipfile import ZipFile, ZIP_DEFLATED


def export(database, product, order, destination):
    with closing(sqlite3.connect(database.absolute().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        payment = None
        policies = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='sale_policies'").fetchone():
            payment = db.execute("""SELECT s.mode, s.created, s.paid, s.fingerprint, s.offer, f.html
                FROM sales s LEFT JOIN sale_offers f ON f.hash=s.offer WHERE s.id=? AND s.product=?""",
                (order, product)).fetchone()
            if payment:
                for path, digest, document in db.execute("""SELECT p.path, p.version, d.document
                        FROM sale_policies p JOIN legal_documents d ON p.version=d.version AND d.path=p.path
                        WHERE p.sale=?""", (order,)):
                    if sha256(document).hexdigest() != digest:
                        raise ValueError("Повреждён документ заказа")
                    policies[path] = document
        rows = db.execute("""
            SELECT o.subject, m.recorded, t.id, m.id, a.version, a.document, b.version, b.document
            FROM order_declarations o
            JOIN legal_events m ON m.id=o.event_id AND m.subject=o.subject AND m.action='materials'
            JOIN legal_events t ON t.receipt=m.receipt AND t.subject=m.subject AND t.action='terms'
                               AND t.recorded=m.recorded
            JOIN legal_documents a ON a.version=t.version AND a.path='/terms'
            JOIN legal_documents b ON b.version=m.version AND b.path='/consent'
            WHERE o.product=? AND o.order_id=?""", (product, order)).fetchmany(2)
    if len(rows) != 1:
        raise ValueError("Нет однозначной пары подтверждений для заказа")
    subject, timestamp, tid, mid, terms, agreement, materials, rules = rows[0]
    if sha256(agreement).hexdigest() != terms or sha256(rules).hexdigest() != materials:
        raise ValueError("Сохранённая версия документа не совпадает с записью")
    summary = (
        "Допустим, · Подтверждения перед анкетой\n\n"
        f"Заказ {order} · {'Книга' if product == 'book' else 'Газета'}\n"
        f"Код аккаунта {subject}\n"
        f"Время подтверждения UTC {datetime.fromtimestamp(timestamp, timezone.utc).isoformat()}\n\n"
        f"Запись № {tid} · Пользовательское соглашение принято\n/terms · SHA-256 {terms}\n\n"
        f"Запись № {mid} · Права на материалы подтверждены заказчиком\n/consent · SHA-256 {materials}\n\n"
        "Выгрузка отражает выбор в сеансе аккаунта. Она не удостоверяет личность, права на конкретное "
        "фото, согласие героя или разрешение передавать его данные внешним сервисам.\n"
    )
    if payment:
        mode, created, paid, fingerprint, offer, html = payment
        expected = {"/terms", "/privacy", "/consent", "/contacts", "/cookies", "/account-consent"}
        if (not html or sha256(html).hexdigest() != offer or set(policies) != expected
                or policies["/terms"] != agreement or policies["/consent"] != rules):
            raise ValueError("Неполная или несовпадающая редакция условий заказа")
        if mode == "live":
            for path, document in policies.items():
                if (path+"="+sha256(document).hexdigest()).encode() not in html:
                    raise ValueError("Редакция документа не соответствует оферте")
        policies["/oferta"] = html
        paid_at = datetime.fromtimestamp(paid, timezone.utc).isoformat() if paid else "не подтверждена"
        summary += (
            f"\nРежим платежа {mode}\n"
            f"Создание заказа UTC {datetime.fromtimestamp(created, timezone.utc).isoformat()}\n"
            f"Оплата UTC — {paid_at}\n"
            f"Контрольная сумма данных заказа SHA-256 {fingerprint}\n"
            f"Оферта SHA-256 {offer}\n"
            "Оформление платежа само по себе не подтверждает оплату или принятие оферты.\n"
        )
    with open(destination, "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as stream:
        with ZipFile(stream, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr("Подтверждения.txt", summary)
            archive.writestr("terms.html.txt", agreement)
            archive.writestr("consent.html.txt", rules)
            for path, document in policies.items():
                if path not in ("/terms", "/consent"):
                    archive.writestr(path[1:]+".html.txt", document)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("product", choices=("book", "newspaper"))
    parser.add_argument("order")
    parser.add_argument("destination", type=Path, help="New ZIP in a restricted directory")
    args = parser.parse_args()
    export(args.database, args.product, args.order, args.destination)
