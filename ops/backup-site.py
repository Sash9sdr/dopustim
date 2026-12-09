"""Create and restore standalone snapshots of the Dopustim SQLite database."""

import argparse
from contextlib import closing, suppress
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory


def snapshot(source, destination):
    if destination.name.endswith(("-wal", "-shm", "-journal")):
        raise ValueError("The output path must not be a SQLite sidecar")
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"Already exists: {destination}")

    with TemporaryDirectory(prefix=".dopustim-", dir=destination.parent) as staging:
        copy = Path(staging, "snapshot.sqlite3")
        copy.touch(mode=0o600)
        uri = source.absolute().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as live, closing(sqlite3.connect(copy)) as saved:
            live.backup(saved, pages=512)
            if saved.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise ValueError("Could not make the snapshot independent of SQLite sidecars")
            if saved.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("SQLite integrity check failed")
            if saved.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("SQLite foreign key check failed")
            tables = {name for name, in saved.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"settings", "customers", "orders"} <= tables:
                raise ValueError("This is not a Dopustim database")
        # Publish the checked file on the same filesystem without replacing another snapshot.
        os.link(copy, destination)


def restore(source, data_dir, demo):
    data_dir.mkdir(mode=0o700)
    target = data_dir / ("demo.sqlite3" if demo else "site.sqlite3")
    try:
        snapshot(source, target)
    except BaseException:
        with suppress(OSError):
            data_dir.rmdir()
        raise
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    backup = commands.add_parser("backup", help="snapshot a SQLite database, including committed WAL changes")
    backup.add_argument("database", type=Path)
    backup.add_argument("snapshot", type=Path)
    recovery = commands.add_parser("restore", help="restore a snapshot into a new data directory")
    recovery.add_argument("snapshot", type=Path)
    recovery.add_argument("data_dir", type=Path)
    recovery.add_argument("--demo", action="store_true", help="use the filename expected by --demo in start-site.py")
    args = parser.parse_args()
    try:
        if args.command == "backup":
            snapshot(args.database, args.snapshot)
            target = args.snapshot
        else:
            target = restore(args.snapshot, args.data_dir, args.demo)
    except (OSError, sqlite3.Error, ValueError) as error:
        parser.exit(1, f"{args.command}: {error}\n")
    print(target)


if __name__ == "__main__":
    main()
