"""The site owner's admin page: players, re-settling a day, backups and server health.

The password comes from the ADMIN_PASSWORD environment variable, or else from
data/admin_password (one line; data/ is never committed). With neither, every
admin request is refused, so a fresh checkout has no admin page at all.

Wrong passwords are counted per server process: after MAX_FAILURES within
FAILURE_WINDOW seconds, every attempt is refused until the window passes.
"""
import os
import secrets
import threading
import time

import nba_fantasy
import prefetch
import store

PASSWORD_FILE = store.DATA_DIR / "admin_password"
MAX_FAILURES = 10
FAILURE_WINDOW = 15 * 60

_failures = []
_lock = threading.Lock()


class AdminDenied(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _password():
    password = os.environ.get("ADMIN_PASSWORD", "").strip()
    if not password and PASSWORD_FILE.exists():
        password = PASSWORD_FILE.read_text().strip()
    return password or None


def check(given):
    """Raise AdminDenied unless `given` is the admin password."""
    password = _password()
    if password is None:
        raise AdminDenied(503, "管理頁尚未啟用：請設定 ADMIN_PASSWORD 環境變數或 data/admin_password 檔案")
    now = time.time()
    with _lock:
        _failures[:] = [t for t in _failures if t > now - FAILURE_WINDOW]
        if len(_failures) >= MAX_FAILURES:
            raise AdminDenied(429, "密碼錯誤太多次，請 15 分鐘後再試")
        if not given or not secrets.compare_digest(given.encode(), password.encode()):
            _failures.append(now)
            raise AdminDenied(401, "管理密碼不正確")


def overview():
    with store.reading() as conn:
        counts = store.counts(conn)
    return {
        "counts": counts,
        "database": {"file": store.DB_FILE.name, "size": store.DB_FILE.stat().st_size},
        "backups": store.list_backups(),
        "prefetch": prefetch.status(),
    }


def users():
    with store.reading() as conn:
        rows = store.list_users(conn)
    return {
        "users": [
            {
                "name": r["name"],
                "days": r["days"],
                "lastDate": r["last_date"],
                "claimed": bool(r["has_token"]),
                "hasPin": bool(r["has_pin"]),
            }
            for r in rows
        ]
    }


def delete_user(key):
    with store.writing() as conn:
        if not store.delete_user(conn, key):
            raise LookupError(key)
    return {"deleted": True}


def login_token(key):
    """The player's token, so the owner can send a lost player their login link.

    A player who never claimed their name gets a token now.
    """
    with store.writing() as conn:
        user = store.get_user(conn, key)
        if user is None:
            raise LookupError(key)
        token = user["token"]
        if not token:
            token = secrets.token_urlsafe(18)
            store.rotate_token(conn, key, token)
    return {"name": user["name"], "token": token}


def resettle(date):
    """Work out `date`'s totals again from the box scores (e.g. after NBA corrected a stat line)."""
    with store.writing() as conn:
        cleared = store.unsettle(conn, date)
    board = nba_fantasy.get_daily_leaderboard(date)
    return {"date": date, "lineups": cleared, "entries": board["entries"]}


class MergeError(Exception):
    pass


def _points(total):
    """Settled total as the API shows it (150.0 -> 150); None while unsettled."""
    return int(total) if total is not None and float(total).is_integer() else total


def _merge_plan(conn, source, target):
    if source == target:
        raise MergeError("不能合併到同一個帳號")
    users = {k: store.get_user(conn, k) for k in (source, target)}
    for k, user in users.items():
        if user is None:
            raise LookupError(k)
    rows = conn.execute(
        "SELECT date, user_key, final_total FROM lineups WHERE user_key IN (?, ?) ORDER BY date",
        (source, target),
    ).fetchall()
    by_date = {}
    for r in rows:
        by_date.setdefault(r["date"], {})[r["user_key"]] = r["final_total"]
    moved, conflicts = [], []
    for date, owners in by_date.items():
        if source not in owners:
            continue
        if target in owners:
            conflicts.append({"date": date, "keep": _points(owners[target]), "drop": _points(owners[source])})
        else:
            moved.append(date)
    return {
        "source": users[source]["name"],
        "target": users[target]["name"],
        "moved": moved,
        "conflicts": conflicts,
    }


def merge_users(source, target, dry_run=False):
    """Move `source`'s lineups to `target`, then delete `source`.

    On a date both played, the main account's (`target`) lineup is kept and
    the other one is dropped. `target` keeps its own name, key, token and PIN,
    so `source`'s login link and PIN stop working. A backup is taken first.
    """
    with store.reading() as conn:
        plan = _merge_plan(conn, source, target)
    if dry_run:
        return {**plan, "dryRun": True}
    backup = store.backup().name
    with store.writing() as conn:
        plan = _merge_plan(conn, source, target)  # again inside the transaction
        conn.execute(
            "UPDATE lineups SET user_key = ? WHERE user_key = ?"
            " AND date NOT IN (SELECT date FROM lineups WHERE user_key = ?)",
            (target, source, target),
        )
        # 週走勢 entries move the same way: on a week both played, the main account's stays.
        conn.execute(
            "UPDATE trend_entries SET user_key = ? WHERE user_key = ?"
            " AND week NOT IN (SELECT week FROM trend_entries WHERE user_key = ?)",
            (target, source, target),
        )
        store.delete_user(conn, source)  # cascades to the dropped lineups
    return {**plan, "dryRun": False, "backup": backup}
