"""ESPN's public NBA feeds, used as a second opinion next to the NBA's own data."""
import json
import urllib.request

from cache import cached

SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates={}"
REQUEST_TIMEOUT = 15
SCHEDULE_TTL = 10 * 60

# ESPN abbreviations that differ from the NBA's tricodes.
TEAMS = {"GS": "GSW", "NY": "NYK", "SA": "SAS", "NO": "NOP", "UTAH": "UTA", "WSH": "WAS"}


def tricode(abbreviation):
    return TEAMS.get(abbreviation, abbreviation)


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
        return res.read()


def _fetch_matchups(game_date):
    data = json.loads(get(SCOREBOARD_URL.format(game_date.replace("-", ""))))
    matchups = set()
    for event in data.get("events", []):
        sides = {c.get("homeAway"): tricode(c["team"]["abbreviation"]) for c in event["competitions"][0]["competitors"]}
        if "away" in sides and "home" in sides:
            matchups.add((sides["away"], sides["home"]))
    return matchups


def matchups(game_date):
    """{(away, home)} NBA tricodes ESPN lists for a US Eastern date (YYYY-MM-DD)."""
    return cached(("espn-schedule", game_date), lambda _: SCHEDULE_TTL, lambda: _fetch_matchups(game_date))
