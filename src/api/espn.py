"""ESPN's public NBA feeds, used as a second opinion next to the NBA's own data.

ESPN answers 403 to a server that asks too often. So every request goes through
get(), which counts requests, and after a 403 or 429 stops asking ESPN at all
for BLOCK_START seconds (doubling, up to BLOCK_MAX, while it keeps refusing).
Callers already treat ESPN as best effort and fall back to the NBA's data.
"""
import datetime as dt
import json
import logging
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

from cache import cached
from source_gate import Gate

log = logging.getLogger("nba")

SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates={}"
SUMMARY_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={}"
REQUEST_TIMEOUT = 15
SCHEDULE_TTL = 30 * 60  # around today, where games can still move
PAST_SCHEDULE_TTL = 12 * 60 * 60  # days that are over don't change
BLOCK_START = 15 * 60
BLOCK_MAX = 2 * 60 * 60
EASTERN = ZoneInfo("America/New_York")

# ESPN abbreviations that differ from the NBA's tricodes.
TEAMS = {"GS": "GSW", "NY": "NYK", "SA": "SAS", "NO": "NOP", "UTAH": "UTA", "WSH": "WAS"}


def tricode(abbreviation):
    return TEAMS.get(abbreviation, abbreviation)


class Blocked(Exception):
    """ESPN is refusing this server; we're leaving it alone for a while."""


GATE = Gate("espn", "ESPN", BLOCK_START, BLOCK_MAX, Blocked)


def get(url):
    GATE.before()
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
            body = res.read()
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            minutes, count, error = GATE.refused(f"HTTP {e.code}")
            log.warning("ESPN answered %s; not asking ESPN for %d minutes (%d requests in the last hour)",
                        e.code, minutes, count)
            raise error from e
        GATE.failed(f"HTTP {e.code}")
        raise
    except Exception as e:
        GATE.failed(type(e).__name__)
        raise
    GATE.ok()
    return body


def status():
    """For /status and the admin page."""
    return GATE.status()


LIVE_TTL = 30
GAME_STATUS = {"pre": 1, "in": 2, "post": 3}  # ESPN state -> NBA gameStatus


def _ordinal(n):
    return {1: "1st", 2: "2nd", 3: "3rd"}.get(n, f"{n}th")


def _period_name(period):
    """4 -> '4th Qtr', 5 -> 'OT', 6 -> '2OT', the way the NBA's live feed writes them."""
    if period <= 4:
        return f"{_ordinal(period)} Qtr"
    return "OT" if period == 5 else f"{period - 4}OT"


def _status(status):
    """ESPN's status as the NBA live feed's (status, statusText, period, clock)."""
    kind = status["type"]
    state, name, period = kind.get("state"), kind.get("name", ""), status.get("period") or 0
    if state == "post":
        return 3, "Final" if period <= 4 else f"Final/{_period_name(period)}", period, ""
    if state != "in":
        return 1, kind.get("shortDetail", ""), 0, ""
    if name == "STATUS_HALFTIME":
        return 2, "Halftime", period, ""
    if name == "STATUS_END_PERIOD":
        return 2, f"End of {_period_name(period)}", period, ""
    return 2, _period_name(period), period, status.get("displayClock", "")


def _fetch_events(game_date):
    data = json.loads(get(SCOREBOARD_URL.format(game_date.replace("-", ""))))
    events = []
    for event in data.get("events", []):
        competition = event["competitions"][0]
        sides = {}
        for c in competition["competitors"]:
            sides[c.get("homeAway")] = {
                "tricode": tricode(c["team"]["abbreviation"]),
                "score": int(c["score"]) if str(c.get("score", "")).isdigit() else None,
                "periods": [int(l.get("value") or 0) for l in c.get("linescores", [])],
            }
        if "away" not in sides or "home" not in sides:
            continue
        status, text, period, clock = _status(competition.get("status") or event["status"])
        events.append({
            "id": event["id"],
            "away": sides["away"]["tricode"],
            "home": sides["home"]["tricode"],
            "status": status,
            "statusText": text,
            "period": period,
            "clock": clock,
            "scores": {side: {"score": v["score"], "periods": v["periods"]} for side, v in sides.items()},
        })
    return events


def events(game_date):
    """[{id, away, home, ...}] ESPN lists for a US Eastern date (YYYY-MM-DD); tricodes are the NBA's.
    Kept for minutes, so use it for the schedule, not for scores."""
    yesterday = (dt.datetime.now(EASTERN) - dt.timedelta(days=1)).date().isoformat()
    ttl = PAST_SCHEDULE_TTL if game_date < yesterday else SCHEDULE_TTL
    return cached(("espn-schedule", game_date), lambda _: ttl, lambda: _fetch_events(game_date))


def live_events(game_date):
    """Like events(), refreshed every LIVE_TTL seconds for scores, clock and status."""
    return cached(("espn-live", game_date), lambda _: LIVE_TTL, lambda: _fetch_events(game_date))


def matchups(game_date):
    """{(away, home)} NBA tricodes ESPN lists for a US Eastern date (YYYY-MM-DD)."""
    return {(e["away"], e["home"]) for e in events(game_date)}


def event_id(game_date, away, home):
    """ESPN's id for the game between these NBA tricodes on that date, or None."""
    return next((e["id"] for e in events(game_date) if (e["away"], e["home"]) == (away, home)), None)


def _made_attempted(value):
    made, _, attempted = (value or "0-0").partition("-")
    return int(made or 0), int(attempted or 0)


def _number(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def box_score(event):
    """One game's box score: {status, teams: [{tricode, players: [{name, position, starter, played,
    minutes, fgm, fga, fg3m, fg3a, ftm, fta, oreb, dreb, ast, stl, blk, tov, pf, pm}]}]}. Not cached."""
    data = json.loads(get(SUMMARY_URL.format(event)))
    state = data["header"]["competitions"][0]["status"]["type"]["state"]
    teams = []
    for team in data.get("boxscore", {}).get("players", []):
        players = []
        for group in team.get("statistics", []):
            keys = group.get("keys", [])
            for a in group.get("athletes", []):
                row = dict(zip(keys, a.get("stats") or []))
                fgm, fga = _made_attempted(row.get("fieldGoalsMade-fieldGoalsAttempted"))
                fg3m, fg3a = _made_attempted(row.get("threePointFieldGoalsMade-threePointFieldGoalsAttempted"))
                ftm, fta = _made_attempted(row.get("freeThrowsMade-freeThrowsAttempted"))
                minutes = _number(row.get("minutes"))
                players.append({
                    "name": a["athlete"].get("displayName", ""),
                    "position": (a["athlete"].get("position") or {}).get("abbreviation", ""),
                    "starter": bool(a.get("starter")),
                    "played": not a.get("didNotPlay") and bool(row) and (minutes > 0 or fga + fta > 0),
                    "minutes": minutes,
                    "fgm": fgm, "fga": fga, "fg3m": fg3m, "fg3a": fg3a, "ftm": ftm, "fta": fta,
                    "oreb": _number(row.get("offensiveRebounds")),
                    "dreb": _number(row.get("defensiveRebounds")),
                    "ast": _number(row.get("assists")),
                    "stl": _number(row.get("steals")),
                    "blk": _number(row.get("blocks")),
                    "tov": _number(row.get("turnovers")),
                    "pf": _number(row.get("fouls")),
                    "pm": _number((row.get("plusMinus") or "0").lstrip("+")),
                })
        teams.append({"tricode": tricode(team["team"]["abbreviation"]), "players": players})
    return {"status": GAME_STATUS.get(state, 1), "teams": teams}
