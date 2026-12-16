"""Read-only operator export for one Perm calendar day. Not a signed destruction act."""
import argparse
from contextlib import closing
import csv
from datetime import date, datetime, time, timedelta
import os
from pathlib import Path
import sqlite3
from zoneinfo import ZoneInfo


def export(database, day, destination):
    zone = ZoneInfo("Asia/Yekaterinburg")
    start = datetime.combine(day, time.min, zone)
    end = start + timedelta(days=1)
    reasons = {"expired": "Истечение срока заявки", "cancelled": "Отмена пользователем"}
    with closing(sqlite3.connect(database.absolute().as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("""SELECT id, subject, removed, reason FROM request_removals
                             WHERE removed>=? AND removed<? ORDER BY removed,id""",
                          (int(start.timestamp()), int(end.timestamp()))).fetchall()
    # Do not silently overwrite previous evidence or put subject references in stdout.
    with open(destination, "x", encoding="utf-8-sig", newline="",
                          opener=lambda path, flags: os.open(path, flags, 0o600)) as stream:
        writer = csv.writer(stream, delimiter=";")
        writer.writerow(["Номер", "Код субъекта", "Дата и время (Пермь)", "Система", "Категории данных", "Причина"])
        for number, subject, removed, reason in rows:
            writer.writerow([number, subject, datetime.fromtimestamp(removed, zone).isoformat(),
                             "Допустим, / dopustim-story.ru / заявки",
                             "Электронная почта в записи заявки, вид подарка, время подачи",
                             reasons[reason]])
    return len(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("day", type=date.fromisoformat, help="YYYY-MM-DD (Perm time)")
    parser.add_argument("destination", type=Path, help="New CSV in a restricted directory")
    args = parser.parse_args()
    print("Строк в выгрузке:", export(args.database, args.day, args.destination))
