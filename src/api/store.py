"""SQLite storage for the daily fantasy game.

Tables:

    users   (key, name, token, pin_hash, ...)  key = case-folded nickname
    lineups (date, user_key, slots, final_total, scoring_version, pick_points)
    price_days (date, source, computed_at)            one row per date whose prices are fixed
    prices  (date, player_id, base_salary, price, expected)
    notices (id, user_key, date, message, created_at, seen)
    trend_entries   (week, user_key, picks, final_total, scoring_version)   週走勢 (weekly_trend.py)
    trend_baselines (week, player_id, baseline, games)
    trend_weeks     (week, source, computed_at)       weeks whose baselines are fixed
    trend_games     (week, player_id, game_id, date, points, played, source)

`slots` and `pick_points` are JSON. Renaming a player changes `users.key`, and
the foreign key carries it over to every lineup.

Every write runs in its own transaction (`BEGIN IMMEDIATE`), so several server
processes (the dev backend and scripts/serve.sh) can share one database file
without overwriting each other's changes.

On first use, an existing fantasy.json (the old storage) is imported once and
renamed to fantasy.json.imported.
"""
import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

DATA_DIR = Path(__file__).parent / "data"
DB_FILE = Path(os.environ.get("FANTASY_DB_FILE", DATA_DIR / "fantasy.db"))
JSON_FILE = Path(os.environ.get("FANTASY_DATA_FILE", DATA_DIR / "fantasy.json"))
BACKUP_DIR = Path(os.environ.get("FANTASY_BACKUP_DIR", DATA_DIR / "backups"))
BACKUPS_KEPT = 14

# Single-player JSON files ({date: lineup}) belonged to this nickname.
LEGACY_NAME = "玩家1"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    key   TEXT PRIMARY KEY,
    name  TEXT NOT NULL,
    token TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS lineups (
    date            TEXT NOT NULL,
    user_key        TEXT NOT NULL REFERENCES users(key) ON UPDATE CASCADE ON DELETE CASCADE,
    slots           TEXT NOT NULL,
    final_total     REAL,
    scoring_version INTEGER,
    pick_points     TEXT,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (date, user_key)
);
CREATE INDEX IF NOT EXISTS lineups_user ON lineups(user_key);
CREATE TABLE IF NOT EXISTS price_days (
    date        TEXT PRIMARY KEY,
    source      TEXT NOT NULL,
    computed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS prices (
    date        TEXT NOT NULL,
    player_id   INTEGER NOT NULL,
    base_salary INTEGER NOT NULL,
    price       INTEGER NOT NULL,
    expected    REAL,
    PRIMARY KEY (date, player_id)
);
CREATE TABLE IF NOT EXISTS notices (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_key   TEXT NOT NULL REFERENCES users(key) ON UPDATE CASCADE ON DELETE CASCADE,
    date       TEXT NOT NULL,
    message    TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    seen       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS notices_user ON notices(user_key, seen);
CREATE TABLE IF NOT EXISTS trend_entries (
    week            TEXT NOT NULL,
    user_key        TEXT NOT NULL REFERENCES users(key) ON UPDATE CASCADE ON DELETE CASCADE,
    picks           TEXT NOT NULL,
    final_total     REAL,
    scoring_version INTEGER,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (week, user_key)
);
CREATE INDEX IF NOT EXISTS trend_entries_user ON trend_entries(user_key);
CREATE TABLE IF NOT EXISTS trend_weeks (
    week        TEXT PRIMARY KEY,
    source      TEXT NOT NULL,
    computed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS trend_baselines (
    week      TEXT NOT NULL,
    player_id INTEGER NOT NULL,
    baseline  REAL NOT NULL,
    games     INTEGER NOT NULL,
    PRIMARY KEY (week, player_id)
);
CREATE TABLE IF NOT EXISTS trend_games (
    week      TEXT NOT NULL,
    player_id INTEGER NOT NULL,
    game_id   TEXT NOT NULL,
    date      TEXT NOT NULL,
    points    REAL NOT NULL,
    played    INTEGER NOT NULL,
    source    TEXT NOT NULL,
    PRIMARY KEY (week, player_id, game_id)
);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

# Columns added after the first release; created on databases that predate them.
USER_COLUMNS = {
    "pin_hash": "TEXT",  # optional PIN for signing in on another device
    "pin_failures": "INTEGER NOT NULL DEFAULT 0",
    "pin_locked_until": "REAL",  # unix time; wrong PINs lock the name for a while
}

_ready = False
_init_lock = threading.Lock()


def user_key(name):
    return " ".join(name.split()).casefold()


def _connect():
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    # Autocommit mode: transactions are opened explicitly below.
    conn = sqlite3.connect(DB_FILE, timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


def _ensure_ready():
    global _ready
    if _ready:
        return
    with _init_lock:
        if _ready:
            return
        conn = _connect()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(SCHEMA)
            have = {row["name"] for row in conn.execute("PRAGMA table_info(users)")}
            for column, kind in USER_COLUMNS.items():
                if column not in have:
                    conn.execute(f"ALTER TABLE users ADD COLUMN {column} {kind}")
            conn.execute("BEGIN IMMEDIATE")
            try:
                _import_json(conn)
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()
        _ready = True


def _import_json(conn):
    """Copy the old fantasy.json into an empty database, then rename the file."""
    if not JSON_FILE.exists():
        return
    if conn.execute("SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM lineups)").fetchone()[0]:
        return  # another process already imported it
    data = json.loads(JSON_FILE.read_text())
    if "lineups" not in data:
        key = user_key(LEGACY_NAME)
        data = {
            "users": {key: {"name": LEGACY_NAME, "token": None}} if data else {},
            "lineups": {date: {key: entry} for date, entry in data.items()},
        }
    users = dict(data.get("users", {}))
    for entries in data.get("lineups", {}).values():
        for key in entries:
            users.setdefault(key, {"name": key, "token": None})
    conn.executemany(
        "INSERT INTO users (key, name, token) VALUES (?, ?, ?)",
        [(key, u.get("name", key), u.get("token")) for key, u in users.items()],
    )
    conn.executemany(
        "INSERT INTO lineups (date, user_key, slots, final_total, scoring_version, pick_points)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        [
            (
                date, key, json.dumps(e.get("slots", {}), ensure_ascii=False),
                e.get("finalTotal"), e.get("scoringVersion"),
                json.dumps(e["pickPoints"], ensure_ascii=False) if e.get("pickPoints") is not None else None,
            )
            for date, entries in data.get("lineups", {}).items()
            for key, e in entries.items()
        ],
    )
    JSON_FILE.rename(JSON_FILE.with_name(JSON_FILE.name + ".imported"))


@contextmanager
def reading():
    _ensure_ready()
    conn = _connect()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def writing():
    """A write transaction; other writers wait until it commits."""
    _ensure_ready()
    conn = _connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def _entry(row):
    total = row["final_total"]
    if total is not None and float(total).is_integer():
        total = int(total)  # same numbers the API returned before SQLite
    entry = {"slots": json.loads(row["slots"]), "finalTotal": total}
    if row["scoring_version"] is not None:
        entry["scoringVersion"] = row["scoring_version"]
    if row["pick_points"] is not None:
        entry["pickPoints"] = json.loads(row["pick_points"])
    return entry


def load(conn=None):
    """Everything as {"users": {key: {name, token}}, "lineups": {date: {key: entry}}}."""
    if conn is None:
        with reading() as conn:
            return load(conn)
    data = {"users": {}, "lineups": {}}
    for row in conn.execute("SELECT key, name, token FROM users"):
        data["users"][row["key"]] = {"name": row["name"], "token": row["token"]}
    for row in conn.execute("SELECT * FROM lineups ORDER BY date, rowid"):
        data["lineups"].setdefault(row["date"], {})[row["user_key"]] = _entry(row)
    return data


def get_user(conn, key):
    row = conn.execute("SELECT key, name, token FROM users WHERE key = ?", (key,)).fetchone()
    return {"name": row["name"], "token": row["token"]} if row else None


def get_entry(conn, date, key):
    row = conn.execute("SELECT * FROM lineups WHERE date = ? AND user_key = ?", (date, key)).fetchone()
    return _entry(row) if row else None


def put_user(conn, key, name, token):
    conn.execute(
        "INSERT INTO users (key, name, token) VALUES (?, ?, ?)"
        " ON CONFLICT(key) DO UPDATE SET name = excluded.name, token = excluded.token",
        (key, name, token),
    )


def rename_user(conn, key, new_key, new_name):
    conn.execute("UPDATE users SET key = ?, name = ? WHERE key = ?", (new_key, new_name, key))


def rotate_token(conn, key, token):
    conn.execute("UPDATE users SET token = ? WHERE key = ?", (token, key))


def delete_user(conn, key):
    """Remove a player and (through the foreign key) every lineup of theirs."""
    return conn.execute("DELETE FROM users WHERE key = ?", (key,)).rowcount


def get_login(conn, key):
    """The user's row including the PIN columns, or None."""
    row = conn.execute("SELECT * FROM users WHERE key = ?", (key,)).fetchone()
    return dict(row) if row else None


def set_pin(conn, key, pin_hash):
    conn.execute(
        "UPDATE users SET pin_hash = ?, pin_failures = 0, pin_locked_until = NULL WHERE key = ?",
        (pin_hash, key),
    )


def pin_attempt(conn, key, failures, locked_until=None):
    conn.execute(
        "UPDATE users SET pin_failures = ?, pin_locked_until = ? WHERE key = ?",
        (failures, locked_until, key),
    )


def list_users(conn):
    """Every player with how many days they played and their latest day."""
    rows = conn.execute(
        "SELECT u.key, u.name, u.token IS NOT NULL AS has_token, u.pin_hash IS NOT NULL AS has_pin,"
        " COUNT(l.date) AS days, MAX(l.date) AS last_date"
        " FROM users u LEFT JOIN lineups l ON l.user_key = u.key GROUP BY u.key ORDER BY u.name"
    )
    return [dict(r) for r in rows]


def unsettle(conn, date):
    """Forget the settled totals of `date`, so they are worked out again on the next read."""
    return conn.execute(
        "UPDATE lineups SET final_total = NULL, scoring_version = NULL, pick_points = NULL WHERE date = ?",
        (date,),
    ).rowcount


def counts(conn):
    return {
        "users": conn.execute("SELECT COUNT(*) FROM users").fetchone()[0],
        "lineups": conn.execute("SELECT COUNT(*) FROM lineups").fetchone()[0],
        "days": conn.execute("SELECT COUNT(DISTINCT date) FROM lineups").fetchone()[0],
    }


def list_backups():
    copies = sorted(BACKUP_DIR.glob("fantasy-*.db"), reverse=True) if BACKUP_DIR.exists() else []
    return [{"name": c.name, "size": c.stat().st_size, "time": c.stat().st_mtime} for c in copies]


def put_lineup(conn, date, key, slots):
    """Save a lineup's picks; it counts as unsettled again."""
    conn.execute(
        "INSERT INTO lineups (date, user_key, slots) VALUES (?, ?, ?)"
        " ON CONFLICT(date, user_key) DO UPDATE SET slots = excluded.slots, final_total = NULL,"
        " scoring_version = NULL, pick_points = NULL, updated_at = datetime('now')",
        (date, key, json.dumps(slots, ensure_ascii=False)),
    )


def delete_lineup(conn, date, key):
    conn.execute("DELETE FROM lineups WHERE date = ? AND user_key = ?", (date, key))


def settle(date, key, total, scoring_version, pick_points):
    with writing() as conn:
        conn.execute(
            "UPDATE lineups SET final_total = ?, scoring_version = ?, pick_points = ?, updated_at = datetime('now')"
            " WHERE date = ? AND user_key = ?",
            (total, scoring_version, json.dumps(pick_points, ensure_ascii=False), date, key),
        )


def backup(target=None):
    """Copy the database (consistent even while it's in use) and keep the newest BACKUPS_KEPT copies."""
    _ensure_ready()
    if target is None:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        target = BACKUP_DIR / f"fantasy-{time.strftime('%Y%m%d-%H%M%S')}.db"
    source = _connect()
    try:
        dest = sqlite3.connect(target)
        try:
            source.backup(dest)
        finally:
            dest.close()
    finally:
        source.close()
    if target.parent == BACKUP_DIR:
        for old in sorted(BACKUP_DIR.glob("fantasy-*.db"))[:-BACKUPS_KEPT]:
            old.unlink()
    return target


def last_backup_time():
    """Unix time of the newest automatic backup, or 0."""
    copies = sorted(BACKUP_DIR.glob("fantasy-*.db")) if BACKUP_DIR.exists() else []
    return copies[-1].stat().st_mtime if copies else 0


# ---------- daily prices ----------

def get_prices(conn, date):
    """(source, {player id: {"baseSalary", "price", "expected"}}) for a date whose prices are fixed, or None."""
    day = conn.execute("SELECT source FROM price_days WHERE date = ?", (date,)).fetchone()
    if not day:
        return None
    rows = conn.execute("SELECT * FROM prices WHERE date = ?", (date,))
    return day["source"], {
        r["player_id"]: {"baseSalary": r["base_salary"], "price": r["price"], "expected": r["expected"]}
        for r in rows
    }


def latest_price_date(conn, before):
    """The newest date before `before` whose prices are fixed, or None."""
    row = conn.execute("SELECT MAX(date) FROM price_days WHERE date < ?", (before,)).fetchone()
    return row[0]


def put_prices(conn, date, source, prices):
    """Fix `date`'s prices. Returns False if another process already did."""
    if conn.execute("SELECT 1 FROM price_days WHERE date = ?", (date,)).fetchone():
        return False
    conn.execute("INSERT INTO price_days (date, source) VALUES (?, ?)", (date, source))
    conn.executemany(
        "INSERT INTO prices (date, player_id, base_salary, price, expected) VALUES (?, ?, ?, ?, ?)",
        [(date, pid, p["baseSalary"], p["price"], p.get("expected")) for pid, p in prices.items()],
    )
    return True


def delete_prices(conn, date):
    conn.execute("DELETE FROM prices WHERE date = ?", (date,))
    return conn.execute("DELETE FROM price_days WHERE date = ?", (date,)).rowcount


def entries_for(conn, date):
    """{user key: entry} for every lineup on `date`."""
    return {r["user_key"]: _entry(r) for r in conn.execute("SELECT * FROM lineups WHERE date = ?", (date,))}


# ---------- notices ----------

def add_notice(conn, key, date, message):
    conn.execute("INSERT INTO notices (user_key, date, message) VALUES (?, ?, ?)", (key, date, message))


def unseen_notices(conn, key):
    rows = conn.execute(
        "SELECT id, date, message, created_at FROM notices WHERE user_key = ? AND seen = 0 ORDER BY id", (key,)
    )
    return [{"id": r["id"], "date": r["date"], "message": r["message"], "createdAt": r["created_at"]} for r in rows]


def mark_notices_seen(conn, key, ids):
    conn.executemany("UPDATE notices SET seen = 1 WHERE user_key = ? AND id = ?", [(key, i) for i in ids])


# ---------- 週走勢 (weekly_trend.py) ----------

def _trend_entry(row):
    total = row["final_total"]
    if total is not None and float(total).is_integer():
        total = int(total)
    return {"picks": json.loads(row["picks"]), "finalTotal": total, "scoringVersion": row["scoring_version"]}


def trend_entries(conn, week):
    """{user key: {"picks", "finalTotal", "scoringVersion"}} for one week."""
    rows = conn.execute("SELECT * FROM trend_entries WHERE week = ?", (week,))
    return {r["user_key"]: _trend_entry(r) for r in rows}


def all_trend_entries(conn):
    """{week: {user key: entry}} for every week."""
    weeks = {}
    for r in conn.execute("SELECT * FROM trend_entries ORDER BY week"):
        weeks.setdefault(r["week"], {})[r["user_key"]] = _trend_entry(r)
    return weeks


def put_trend_picks(conn, week, key, picks):
    conn.execute(
        "INSERT INTO trend_entries (week, user_key, picks) VALUES (?, ?, ?)"
        " ON CONFLICT(week, user_key) DO UPDATE SET picks = excluded.picks, final_total = NULL,"
        " scoring_version = NULL, updated_at = datetime('now')",
        (week, key, json.dumps(picks, ensure_ascii=False)),
    )


def delete_trend_entry(conn, week, key):
    conn.execute("DELETE FROM trend_entries WHERE week = ? AND user_key = ?", (week, key))


def settle_trend(conn, week, totals, scoring_version):
    conn.executemany(
        "UPDATE trend_entries SET final_total = ?, scoring_version = ?, updated_at = datetime('now')"
        " WHERE week = ? AND user_key = ?",
        [(total, scoring_version, week, key) for key, total in totals.items()],
    )


def unsettle_trend(conn, week):
    conn.execute("UPDATE trend_entries SET final_total = NULL, scoring_version = NULL WHERE week = ?", (week,))
    conn.execute("DELETE FROM trend_games WHERE week = ?", (week,))


def trend_baselines(conn, week):
    """(source, {player id: {"baseline", "games"}}) once the week's baselines are fixed, else None."""
    day = conn.execute("SELECT source FROM trend_weeks WHERE week = ?", (week,)).fetchone()
    if not day:
        return None
    rows = conn.execute("SELECT * FROM trend_baselines WHERE week = ?", (week,))
    return day["source"], {r["player_id"]: {"baseline": r["baseline"], "games": r["games"]} for r in rows}


def put_trend_baselines(conn, week, source, baselines):
    """Fix the week's baselines. False if another process already did."""
    if conn.execute("SELECT 1 FROM trend_weeks WHERE week = ?", (week,)).fetchone():
        return False
    conn.execute("INSERT INTO trend_weeks (week, source) VALUES (?, ?)", (week, source))
    conn.executemany(
        "INSERT INTO trend_baselines (week, player_id, baseline, games) VALUES (?, ?, ?, ?)",
        [(week, pid, b["baseline"], b["games"]) for pid, b in baselines.items()],
    )
    return True


def trend_games(conn, week):
    """{player id: {game id: {"date", "points", "played", "source"}}} recorded for the week."""
    games = {}
    for r in conn.execute("SELECT * FROM trend_games WHERE week = ?", (week,)):
        games.setdefault(r["player_id"], {})[r["game_id"]] = {
            "date": r["date"], "points": r["points"], "played": bool(r["played"]), "source": r["source"],
        }
    return games


def put_trend_game(conn, week, player_id, game_id, date, points, played, source):
    conn.execute(
        "INSERT INTO trend_games (week, player_id, game_id, date, points, played, source)"
        " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(week, player_id, game_id) DO UPDATE SET"
        " points = excluded.points, played = excluded.played, source = excluded.source",
        (week, player_id, game_id, date, points, int(played), source),
    )


def get_setting(conn, key):
    """A JSON value saved with put_setting, or None."""
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return json.loads(row["value"]) if row else None


def put_setting(conn, key, value):
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(value)),
    )
