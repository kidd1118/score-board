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
