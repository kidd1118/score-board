"""Daily game prices: a player's real salary, raised when his play is worth more.

    price = max(real salary, PRICE_PER_POINT x expected fantasy points), at most PRICE_CEILING

Expected points blend his last RECENT_GAMES games with his season average, both
from games before the date, so a date's prices never depend on its own games.
Real salary is the floor: a player is never cheaper than his contract.

Each date's prices are worked out once and fixed (tables price_days/prices) as
soon as every game of the day before is final, or failing that when the date's
first game tips off. Until then the date is "provisional": the pool shows prices
worked out from the latest data, and picks are saved at that price.

Fixing a date reprices every pick of that date whose game hasn't started. A
lineup the new prices take over the salary cap has its raised players swapped,
biggest raise first, for the player with the most expected points who fits the
slot and the money left; its owner gets a notice. A lineup is changed at most
once this way, because only that date's lineups are repriced, and only once.

FANTASY_PRICING=0 turns this off (every price is the real salary). Dates before
PRICING_START always use real salaries.
"""
import datetime as dt
import logging
import os
import threading
import time

import nba_fantasy
import nba_games
import store
from cache import describe

log = logging.getLogger("nba")

PRICING_START = os.environ.get("FANTASY_PRICING_START", "2026-12-04")
PRICE_PER_POINT = 600_000
PRICE_CEILING = 45_000_000
PRICE_STEP = 10_000  # prices are rounded to this
RECENT_GAMES = 10
RECENT_WEIGHT = 0.5  # the rest is the season average
MIN_GAMES = 5  # fewer games this season: real salary
RETRY_AFTER = 10 * 60  # seconds between attempts to fix a date that isn't ready

_attempts = {}  # date -> time.monotonic() of the last attempt to fix it
_fix_lock = threading.Lock()


def enabled():
    return os.environ.get("FANTASY_PRICING", "1") not in ("0", "false", "no")


def priced(date):
    return enabled() and date >= PRICING_START


# ---------- the formula ----------

def expected_points(games):
    """Expected fantasy points from a player's [(date, points), ...] before the date, or None."""
    if len(games) < MIN_GAMES:
        return None
    points = [p for _, p in games]
    recent = points[-RECENT_GAMES:]
    blend = RECENT_WEIGHT * sum(recent) / len(recent) + (1 - RECENT_WEIGHT) * sum(points) / len(points)
    return round(blend, 1)


def price(base_salary, expected):
    if expected is None:
        return base_salary
    value = round(PRICE_PER_POINT * expected / PRICE_STEP) * PRICE_STEP
    return max(base_salary, min(value, PRICE_CEILING))


def compute(date, force=False, logs=None):
    """{player id: {"baseSalary", "price", "expected"}} for every player, from games before `date`."""
    if logs is None:
        logs = nba_fantasy._game_logs(date, force)
    table = {}
    for p in nba_fantasy._players():
        games = [g for g in logs.get(p["id"], []) if g[0] < date]
        expected = expected_points(games)
        table[p["id"]] = {"baseSalary": p["salary"], "price": price(p["salary"], expected), "expected": expected}
    return table


# ---------- fixing a date ----------

def _day_before(date):
    return (dt.date.fromisoformat(date) - dt.timedelta(days=1)).isoformat()


def _ready(date):
    """True once every game of the day before is final, or a game of `date` has started."""
    if _started(date):
        return True
    return all(g["status"] == nba_fantasy.FINAL for g in nba_games.get_games(_day_before(date))["games"])


def _started(date):
    return any(g["status"] != nba_fantasy.SCHEDULED for g in nba_games.get_games(date)["games"])


def prices_for(date):
    """("off" | "fixed" | "provisional", {player id: {"baseSalary", "price", "expected"}}).

    Players missing from the table cost their real salary.
    """
    if not priced(date):
        return "off", {}
    with store.reading() as conn:
        fixed = store.get_prices(conn, date)
    if fixed:
        return "fixed", fixed[1]
    if _try_fix(date):
        with store.reading() as conn:
            return "fixed", store.get_prices(conn, date)[1]
    return "provisional", _provisional(date)


def _provisional(date):
    try:
        return compute(date)
    except Exception:
        with store.reading() as conn:
            latest = store.latest_price_date(conn, date)
            return store.get_prices(conn, latest)[1] if latest else {}


def ensure(date):
    """Fix `date`'s prices if they're due (for the background thread). Cheap when nothing is due."""
    if not priced(date):
        return False
    with store.reading() as conn:
        if store.get_prices(conn, date):
            return False
    return _try_fix(date)


def _try_fix(date):
    """fix(date) if it's due, at most once every RETRY_AFTER seconds per date. True once fixed."""
    with _fix_lock:  # one thread at a time; the others wait and then find it fixed
        with store.reading() as conn:
            if store.get_prices(conn, date):
                return True
        now = time.monotonic()
        if now - _attempts.get(date, float("-inf")) < RETRY_AFTER:
            return False
        try:
            if not _ready(date):
                return False
            _attempts[date] = now
            return fix(date)
        except Exception as e:
            log.warning("prices for %s: not fixed yet: %s", date, describe(e))
            return False


def fix(date):
    """Work out `date`'s prices, store them and reprice that date's lineups. False if already fixed.

    Waits (raises) while the NBA's game logs don't have the day before yet, unless
    `date`'s games have started.
    """
    try:
        logs = nba_fantasy._game_logs(date, force=True)
        before = _day_before(date)
        if nba_games.get_games(before)["games"] and not _started(date):
            if not any(day == before for games in logs.values() for day, _ in games):
                raise LookupError(f"the NBA's game logs don't have {before} yet")
        table, source = compute(date, logs=logs), "games"
    except Exception as e:
        if not _started(date):
            raise  # try again later; the date stays provisional
        # Games are under way: fix what we have rather than leave picks unpriced.
        log.warning("prices for %s: %s; using the latest prices instead", date, describe(e))
        table, source = _provisional(date), "fallback"
    pool = nba_fantasy._base_pool(date)["players"]
    games = {g["id"]: g for g in nba_games.get_games(date)["games"]}
    backed_up = False
    with store.writing() as conn:
        if not store.put_prices(conn, date, source, table):
            return False
        for key, entry in store.entries_for(conn, date).items():
            slots, notices = reprice(date, entry.get("slots", {}), table, pool, games)
            if slots == entry.get("slots", {}):
                continue
            if notices and not backed_up:
                store.backup()  # the copy is taken before this transaction commits
                backed_up = True
            if slots:
                store.put_lineup(conn, date, key, slots)
            else:
                store.delete_lineup(conn, date, key)
            for message in notices:
                store.add_notice(conn, key, date, message)
    log.info("prices for %s fixed from %s (%d players)", date, source, len(table))
    return True


def _m(amount):
    return f"${amount / 1e6:.2f}M"


def reprice(date, slots, table, pool, games):
    """(new slots, notices) for one lineup at the fixed prices. See the module docstring."""
    def open_(pick):
        return games.get(pick["gameId"], {}).get("status", nba_fantasy.SCHEDULED) == nba_fantasy.SCHEDULED

    new, raises = {}, []
    for slot, pick in slots.items():
        row = table.get(pick["id"])
        if not open_(pick) or not row:
            new[slot] = pick
            continue
        old = nba_fantasy._pick_salary(pick)
        new[slot] = {**pick, "salary": row["price"], "baseSalary": row["baseSalary"]}
        if row["price"] > old:
            raises.append((row["price"] - old, slot))

    def total():
        return sum(nba_fantasy._pick_salary(p) for p in new.values())

    notices = []
    cap = nba_fantasy.SALARY_CAP
    for raise_, slot in sorted(raises, reverse=True):
        if total() <= cap:
            break
        out = new.pop(slot)
        budget = cap - total()
        taken = {p["id"] for p in new.values()}
        candidates = [
            p for p in pool
            if slot in p["slots"] and not p["locked"] and p["id"] not in taken
            and (p.get("injury") or {}).get("status") not in nba_fantasy.AUTO_SKIP_INJURIES
            and _cost(p, table) <= budget
        ]
        lead = f"{date} 的陣容：{out['name']} 身價調整後漲了 {_m(raise_)}，總薪資超過上限 {_m(cap)}，"
        if not candidates:
            notices.append(lead + "找不到薪資內可以替補的球員，這個位置已清空。")
            continue
        best = max(candidates, key=lambda p: (_expected(p, table), -_cost(p, table), -p["id"]))
        new[slot] = {
            "id": best["id"], "name": best["name"], "team": best["team"], "teamId": best["teamId"],
            "position": best["position"], "gameId": best["game"]["id"],
            "salary": _cost(best, table), "baseSalary": best["salary"], "auto": True,
        }
        notices.append(lead + f"已自動換成 {best['name']}（{_m(_cost(best, table))}）。比賽開始前還可以自己換人。")
    return new, notices


def _cost(player, table):
    row = table.get(player["id"])
    return row["price"] if row else player["salary"]


def _expected(player, table):
    row = table.get(player["id"])
    if row and row.get("expected") is not None:
        return row["expected"]
    return player.get("avgPoints") or 0
