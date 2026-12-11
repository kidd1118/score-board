"""週走勢 (weekly trend): who picks the players whose form is up this week.

A week runs Monday to Sunday (US Eastern dates) and is named by its Monday.
Before the week's first tip-off each player picks PICKS NBA players; any player
will do, except one listed Out or out for the season (OFS) for his first game of
the week, or one with fewer than MIN_GAMES games this season before Monday. The
picks lock at the week's first tip-off.

    form change = average fantasy points over the games he played this week
                  - his season average (every game before Monday)

Games he didn't play don't count; a player who plays no game all week scores 0.
A player's score is the sum of the changes of his picks (it can be negative).

Baselines are fixed once after the lock (trend_weeks/trend_baselines), as soon
as the NBA's game logs include the Sunday before. Each finished game's fantasy
points for a picked player are stored (trend_games) the first time it is seen
final, so a week settles from the database alone, once every regular-season
game of the week is final or at SETTLE_CUTOFF. During the week the page adds
games in progress, marked as live.

FANTASY_TREND=0 turns the mode off.
"""
import datetime as dt
import logging
import os
import threading
import time
from zoneinfo import ZoneInfo

from nba_api.stats.endpoints import scheduleleaguev2

import nba_fantasy as nf
import nba_games
import nba_injuries
import store
from cache import cached, describe

log = logging.getLogger("nba")

EASTERN = ZoneInfo("America/New_York")
PICKS = 3
MIN_GAMES = 5
RECENT_GAMES = 5  # games in each player's form chart
SETTLE_CUTOFF = dt.timedelta(days=8, hours=6)  # after Monday 00:00 ET: Tuesday 06:00 ET
SCHEDULE_TTL = 10 * 60
SEASON_SCHEDULE_TTL = 6 * 60 * 60
RETRY_AFTER = 10 * 60  # between attempts to fix baselines that aren't ready
RECORD_EVERY = 60  # between passes that store finished games

BADGES = [  # display order
    {"id": "trend_champion", "icon": "🏆", "name": "週冠軍", "description": "Weekly Trends 拿過第一（當週至少兩人參加）"},
    {"id": "trend_podium", "icon": "🥈", "name": "週前三", "description": "Weekly Trends 單週前三名（當週至少 4 人參加）"},
    {"id": "trend_plus30", "icon": "🚀", "name": "單週 +30", "description": "Weekly Trends 單週 +30 分以上"},
    {"id": "trend_oracle", "icon": "🔮", "name": "先知", "description": "選中單週比基準高 15 分以上的球員"},
    {"id": "trend_allup", "icon": "🎯", "name": "三箭齊發", "description": "同一週選的 3 位球員都是正分"},
    {"id": "trend_streak", "icon": "📈", "name": "連續正分", "description": "Weekly Trends 連續 3 週正分"},
    {"id": "trend_veteran", "icon": "📆", "name": "週週報到", "description": "參加滿 10 週 Weekly Trends"},
    {"id": "both", "icon": "🎽", "name": "雙棲", "description": "同一週同時玩 Daily Fantasy 和 Weekly Trends"},
]
BADGE_TIERS = [("trend_podium", "trend_champion")]
PLUS_WEEK = 30
ORACLE_CHANGE = 15
STREAK_WEEKS = 3
VETERAN_WEEKS = 10
PODIUM_PLAYERS = 4

_lock = threading.Lock()
_attempts = {}  # week -> time.monotonic() of the last try to fix its baselines
_recorded = {}  # week -> time.monotonic() of the last pass storing finished games


class TrendError(nf.LineupError):
    """A pick that breaks the rules (shown to the player, HTTP 400)."""


def enabled():
    return os.environ.get("FANTASY_TREND", "1") not in ("0", "false", "no")


# ---------- dates ----------

def _now_et():
    return dt.datetime.now(EASTERN)


def current_week():
    today = _now_et().date()
    return (today - dt.timedelta(days=today.weekday())).isoformat()


def check_week(week):
    if dt.date.fromisoformat(week).weekday() != 0:
        raise TrendError("Weekly Trends 的週次要用那一週週一的日期")


def _days(week):
    start = dt.date.fromisoformat(week)
    return [(start + dt.timedelta(days=i)).isoformat() for i in range(7)]


def _shift(date, days):
    return (dt.date.fromisoformat(date) + dt.timedelta(days=days)).isoformat()


def _regular(game):
    return str(game.get("id", "")).startswith("002")


# ---------- schedule and lock ----------

def _fetch_season_schedule(season):
    """{date: [game]} for the whole season, in one NBA request."""
    rows = scheduleleaguev2.ScheduleLeagueV2(
        season=season, league_id="00", timeout=nf.REQUEST_TIMEOUT
    ).get_normalized_dict()["SeasonGames"]
    schedule = {}
    for r in rows:
        game = {
            "id": r.get("gameId"),
            "date": (r.get("gameDateEst") or "")[:10],
            "startTimeUTC": r.get("gameDateTimeUTC"),
            "teams": [r.get("homeTeam_teamId"), r.get("awayTeam_teamId")],
            "tricodes": [r.get("homeTeam_teamTricode"), r.get("awayTeam_teamTricode")],
        }
        if _regular(game) and game["date"]:
            schedule.setdefault(game["date"], []).append(game)
    return schedule


def _fetch_schedule(week):
    try:
        season = cached(
            ("season-schedule", nf._season_for(week)), lambda _: SEASON_SCHEDULE_TTL,
            lambda: _fetch_season_schedule(nf._season_for(week)),
        )
        return {day: season.get(day, []) for day in _days(week)}
    except Exception as e:
        log.warning("週走勢 %s: season schedule unavailable (%s); asking day by day", week, describe(e))
    schedule = {}
    for day in _days(week):
        schedule[day] = [
            {
                "id": g["id"],
                "date": day,
                "startTimeUTC": g.get("startTimeUTC"),
                "teams": [g["home"].get("id"), g["away"].get("id")],
                "tricodes": [g["home"].get("tricode"), g["away"].get("tricode")],
            }
            for g in nba_games.get_games(day)["games"]
            if _regular(g)
        ]
    return schedule


def _schedule(week):
    """{date: [{id, date, startTimeUTC, teams}]} regular-season games of the week."""
    return cached(("trend-schedule", week), lambda _: SCHEDULE_TTL, lambda: _fetch_schedule(week))


def lock_info(week):
    """{"open", "firstDay", "firstTip", "locked"} for the week."""
    schedule = _schedule(week)
    days = [day for day in _days(week) if schedule[day]]
    if not days:
        return {"open": False, "firstDay": None, "firstTip": None, "locked": True}
    first = days[0]
    starts = [g["startTimeUTC"] for g in schedule[first] if g["startTimeUTC"]]
    tip = min(starts) if starts else None
    today = _now_et().date().isoformat()
    if today > first:
        locked = True
    elif today < first:
        locked = False
    else:
        now = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        games = nba_games.get_games(first)["games"]
        locked = any(g["status"] != nf.SCHEDULED for g in games if _regular(g)) or bool(tip and now >= tip)
    return {"open": True, "firstDay": first, "firstTip": tip, "locked": locked}


def _team_games(schedule):
    """{team id: [game, ...]} for the week."""
    by_team = {}
    for games in schedule.values():
        for g in games:
            for team in g["teams"]:
                by_team.setdefault(team, []).append(g)
    return by_team


def matchups(games, team_id):
    """This week's games for a team: [{date, opponent, home, startTimeUTC}] in date order."""
    result = []
    for g in sorted(games, key=lambda g: (g["date"], g["startTimeUTC"] or "")):
        home = g["teams"][0] == team_id
        tricodes = g.get("tricodes") or [None, None]
        result.append({
            "date": g["date"],
            "opponent": tricodes[1] if home else tricodes[0],
            "home": home,
            "startTimeUTC": g["startTimeUTC"],
        })
    return result


def baselines_from_logs(logs, week):
    """{player id: {"baseline", "games"}}: season average fantasy points over games before `week`."""
    result = {}
    for pid, games in logs.items():
        points = [p for day, p in games if day < week]
        if points:
            result[pid] = {"baseline": round(sum(points) / len(points), 1), "games": len(points)}
    return result


def recent_form(games, baseline):
    """The last RECENT_GAMES of [(date, points)], each with its difference from `baseline`."""
    return [
        {"date": day, "points": points, "diff": round(points - baseline, 1)}
        for day, points in sorted(games)[-RECENT_GAMES:]
    ]


# ---------- picking ----------

def get_pool(week):
    """Players whose team plays this week, with their baseline and whether they may be picked."""
    check_week(week)
    info = lock_info(week)
    if not info["open"]:
        return {"week": week, **info, "injuryData": True, "players": []}
    schedule = _schedule(week)
    logs = nf._game_logs(week)
    base = baselines_from_logs(logs, week)
    team_games = _team_games(schedule)
    report = nba_injuries.report_info()
    injury_data = bool(report["official"] or report["espn"])
    statuses = {}
    players = []
    for p in nf._players():
        games = team_games.get(p["teamId"])
        if not games:
            continue
        first = games[0]["date"]
        if first not in statuses:
            statuses[first] = nba_injuries.statuses_for(first)
        injury = statuses[first].get(p["name"], p["team"])
        b = base.get(p["id"], {"baseline": 0, "games": 0})
        reason = None
        if b["games"] < MIN_GAMES:
            reason = f"本季只打了 {b['games']} 場（至少要 {MIN_GAMES} 場）"
        elif injury and injury["status"] in nf.AUTO_SKIP_INJURIES:
            reason = f"傷兵報告：{injury['label']}"
        players.append({
            "id": p["id"],
            "name": p["name"],
            "team": p["team"],
            "teamId": p["teamId"],
            "position": p["position"],
            "baseline": b["baseline"],
            "baselineGames": b["games"],
            "gamesThisWeek": len(games),
            "matchups": matchups(games, p["teamId"]),
            "recent": recent_form([g for g in logs.get(p["id"], []) if g[0] < week], b["baseline"]),
            "injury": injury,
            "eligible": reason is None,
            "reason": reason,
        })
    players.sort(key=lambda p: (-p["baseline"], p["name"]))
    return {"week": week, **info, "injuryData": injury_data, "players": players}


def save_picks(week, key, ids):
    """Replace `key`'s picks for the week. `ids` is a list of up to PICKS player ids."""
    if not enabled():
        raise TrendError("Weekly Trends 暫停中")
    check_week(week)
    ids = [i for i in ids if i]
    if len(ids) > PICKS:
        raise TrendError(f"最多選 {PICKS} 位球員")
    if len(ids) != len(set(ids)):
        raise TrendError("同一位球員只能選一次")
    pool = get_pool(week)
    if not pool["open"]:
        raise TrendError("這週沒有例行賽，不開放 Weekly Trends")
    if pool["locked"]:
        raise TrendError("這週的第一場比賽已經開始，不能再更改")
    if ids and not pool["injuryData"]:
        raise TrendError("傷兵資料暫時抓不到，請稍後再選")
    by_id = {p["id"]: p for p in pool["players"]}
    picks = []
    for pid in ids:
        player = by_id.get(pid)
        if player is None:
            raise TrendError("這位球員的球隊這週沒有比賽")
        if not player["eligible"]:
            raise TrendError(f"{player['name']} 不能選：{player['reason']}")
        picks.append({k: player[k] for k in ("id", "name", "team", "teamId", "position")})
    with store.writing() as conn:
        if picks:
            store.put_trend_picks(conn, week, key, picks)
        else:
            store.delete_trend_entry(conn, week, key)
    return get_week(week, key)


# ---------- fixing baselines, storing games, settling ----------

def _fix_baselines(week):
    """Store the baselines of every picked player. False if there's nothing to do yet."""
    logs = nf._game_logs(week, force=True)
    sunday = _shift(week, -1)
    late = _now_et().date().isoformat() >= _shift(week, 2)
    if nba_games.get_games(sunday)["games"] and not late:
        if not any(day == sunday for games in logs.values() for day, _ in games):
            raise LookupError(f"the NBA's game logs don't have {sunday} yet")
    base = baselines_from_logs(logs, week)
    with store.writing() as conn:
        entries = store.trend_entries(conn, week)
        pids = {p["id"] for e in entries.values() for p in e["picks"]}
        rows = {pid: base.get(pid, {"baseline": 0, "games": 0}) for pid in pids}
        return store.put_trend_baselines(conn, week, "games", rows)


def _try_fix(week):
    with store.reading() as conn:
        if store.trend_baselines(conn, week):
            return True
    now = time.monotonic()
    if now - _attempts.get(week, float("-inf")) < RETRY_AFTER:
        return False
    _attempts[week] = now
    try:
        fixed = _fix_baselines(week)
        log.info("週走勢 %s: baselines fixed", week)
        return fixed
    except Exception as e:
        log.warning("週走勢 %s: baselines not fixed yet: %s", week, describe(e))
        return False


def _record(week, entries):
    """Store fantasy points of picked players for every final game of the week not stored yet."""
    picks = {p["id"]: p for e in entries.values() for p in e["picks"]}
    if not picks:
        return
    current = {p["id"]: p["teamId"] for p in nf._players()}
    with store.reading() as conn:
        stored = store.trend_games(conn, week)
    today = _now_et().date().isoformat()
    for day in _days(week):
        if day > today:
            break
        for g in nba_games.get_games(day)["games"]:
            if not _regular(g) or g["status"] != nf.FINAL:
                continue
            teams = {g["home"].get("id"), g["away"].get("id")}
            pids = [pid for pid, p in picks.items() if p["teamId"] in teams or current.get(pid) in teams]
            done = [stored.get(pid, {}).get(g["id"]) for pid in pids]
            # ESPN's numbers are replaced by the NBA's once those can be fetched.
            if not pids or all(row and row["source"] != "espn" for row in done):
                continue
            box = nf._box(g)
            if box["status"] != nf.FINAL:
                continue
            source = box.get("source", "nba")
            with store.writing() as conn:
                for pid in pids:
                    stats = box["players"].get(pid)
                    played = bool(stats and stats["played"])
                    points = nf.fantasy_points(stats) if played else 0
                    store.put_trend_game(conn, week, pid, g["id"], day, points, played, source)


def _all_final(week):
    for day in _days(week):
        for g in nba_games.get_games(day)["games"]:
            if _regular(g) and g["status"] != nf.FINAL:
                return False
    return True


def _due(week):
    cutoff = dt.datetime.fromisoformat(week).replace(tzinfo=EASTERN) + SETTLE_CUTOFF
    return _now_et() >= cutoff or (_now_et().date().isoformat() > week and _all_final(week))


def tick(week, force=False):
    """Fix baselines, store finished games and settle the week when due. Cheap when there's nothing to do."""
    if not enabled():
        return
    with _lock:
        with store.reading() as conn:
            entries = store.trend_entries(conn, week)
        if not entries:
            return
        stale = [e for e in entries.values() if e["finalTotal"] is not None and e["scoringVersion"] != nf.SCORING_VERSION]
        if stale:  # the scoring rules changed: store the games again
            with store.writing() as conn:
                store.unsettle_trend(conn, week)
            entries = {k: {**e, "finalTotal": None} for k, e in entries.items()}
        if all(e["finalTotal"] is not None for e in entries.values()):
            return
        info = lock_info(week)
        if not info["locked"] or not info["open"]:
            return
        if not _try_fix(week):
            return
        now = time.monotonic()
        if not force and now - _recorded.get(week, float("-inf")) < RECORD_EVERY:
            return
        _recorded[week] = now
        _record(week, entries)
        if _due(week):
            _settle(week, entries)


def _settle(week, entries):
    with store.reading() as conn:
        baselines = store.trend_baselines(conn, week)[1]
        games = store.trend_games(conn, week)
    totals = {
        key: _entry_total([_pick_view(p, baselines, games, {}, week) for p in e["picks"]])
        for key, e in entries.items()
    }
    with store.writing() as conn:
        store.settle_trend(conn, week, totals, nf.SCORING_VERSION)
    log.info("週走勢 %s settled (%d entries)", week, len(totals))


# ---------- views ----------

def form_change(points, baseline):
    """The change for a player who scored `points` in the games he played; 0 with no games."""
    if not points:
        return 0.0
    return round(sum(points) / len(points) - baseline, 1)


def _pick_view(pick, baselines, games, live, week, logs=None):
    b = (baselines or {}).get(pick["id"])
    rows = sorted(
        [{**row, "gameId": gid, "live": False} for gid, row in games.get(pick["id"], {}).items()]
        + [{**row, "gameId": gid, "live": True} for gid, row in live.get(pick["id"], {}).items()],
        key=lambda r: r["date"],
    )
    points = [r["points"] for r in rows if r["played"]]
    view = {
        **pick,
        "baseline": b["baseline"] if b else None,
        "baselineGames": b["games"] if b else None,
        "games": [{k: r[k] for k in ("date", "gameId", "points", "played", "live")} for r in rows],
        "average": round(sum(points) / len(points), 1) if points else None,
        "change": form_change(points, b["baseline"]) if b else 0.0,
    }
    if b:
        # Form chart: the games before the week, then this week's games he played.
        before = [g for g in (logs or {}).get(pick["id"], []) if g[0] < week]
        view["recent"] = recent_form(before + [(r["date"], r["points"]) for r in rows if r["played"]], b["baseline"])
    return view


def _entry_total(picks):
    return round(sum(p["change"] for p in picks), 1)


def _live_rows(week, entries, stored):
    """{player id: {game id: row}} for picked players in games under way today."""
    picks = {p["id"]: p for e in entries.values() for p in e["picks"]}
    today = _now_et().date().isoformat()
    if not picks or today not in _days(week):
        return {}
    live = {}
    for g in nba_games.get_games(today)["games"]:
        if not _regular(g) or g["status"] != nf.LIVE:
            continue
        teams = {g["home"].get("id"), g["away"].get("id")}
        pids = [pid for pid, p in picks.items() if p["teamId"] in teams and g["id"] not in stored.get(pid, {})]
        if not pids:
            continue
        try:
            box = nf._box(g)
        except Exception:
            continue
        for pid in pids:
            stats = box["players"].get(pid)
            if stats and stats["played"]:
                live.setdefault(pid, {})[g["id"]] = {
                    "date": today, "points": nf.fantasy_points(stats), "played": True, "source": "live",
                }
    return live


def _names(conn):
    return {r["key"]: r["name"] for r in conn.execute("SELECT key, name FROM users")}


def get_week(week, key=None):
    """The week's state, every entry ranked once picks lock, and `key`'s own picks."""
    check_week(week)
    info = lock_info(week)
    if info["open"] and info["locked"]:
        try:
            tick(week)
        except Exception as e:
            log.warning("週走勢 %s: %s", week, describe(e))
    with store.reading() as conn:
        entries = store.trend_entries(conn, week)
        fixed = store.trend_baselines(conn, week)
        games = store.trend_games(conn, week)
        names = _names(conn)
    settled = bool(entries) and all(e["finalTotal"] is not None for e in entries.values())
    live = {} if settled or not info["locked"] else _live_rows(week, entries, games)
    baselines = fixed[1] if fixed else None
    if not info["locked"] and key in entries:
        # Before the lock only the owner sees his picks, with today's baselines.
        try:
            base = baselines_from_logs(nf._game_logs(week), week)
        except Exception:
            base = {}
        baselines = base

    try:
        logs = nf._game_logs(week)
    except Exception:
        logs = {}  # the form charts are a nice-to-have
    rows = []
    mine = None
    for user, e in entries.items():
        visible = info["locked"] or user == key
        picks = [_pick_view(p, baselines, games, live, week, logs) for p in e["picks"]] if visible else None
        total = e["finalTotal"] if e["finalTotal"] is not None else (_entry_total(picks) if picks and info["locked"] else 0)
        row = {"player": names.get(user, user), "total": total, "final": e["finalTotal"] is not None,
               "picks": picks if info["locked"] else None, "count": len(e["picks"])}
        rows.append(row)
        if user == key:
            mine = {**row, "picks": picks}
    rows.sort(key=lambda r: (-r["total"], r["player"].casefold()))
    if info["locked"]:
        nf._rank(rows, lambda r: r["total"])
    owners = {}
    if info["locked"]:
        for e in entries.values():
            for p in e["picks"]:
                owners.setdefault(p["id"], {"name": p["name"], "team": p["team"], "count": 0})["count"] += 1
    return {
        "week": week,
        "days": [week, _shift(week, 6)],
        **info,
        "enabled": enabled(),
        "baselinesFixed": fixed is not None,
        "settled": settled,
        "picks": PICKS,
        "entries": rows,
        "mine": mine,
        "owners": sorted(owners.values(), key=lambda o: (-o["count"], o["name"])),
    }


# ---------- all weeks ----------

def _badges(weeks, changes=None, lineups=None):
    """{user key: set of badge ids} from settled weeks.

    `changes` is {week: {player id: change}} for the settled weeks and `lineups`
    the Daily Fantasy lineups (for 雙棲). Only the highest tier of a chain is kept.
    """
    earned = {}
    streak = {}
    previous = {}
    played = {}
    for week in sorted(weeks):
        entries = {k: e for k, e in weeks[week].items() if e["finalTotal"] is not None}
        if not entries:
            continue
        totals = [e["finalTotal"] for e in entries.values()]
        best = max(totals)
        week_changes = (changes or {}).get(week, {})
        for key, e in entries.items():
            got = earned.setdefault(key, set())
            played[key] = played.get(key, 0) + 1
            total = e["finalTotal"]
            if len(entries) >= 2 and total == best:
                got.add("trend_champion")
            if len(entries) >= PODIUM_PLAYERS and sum(t > total for t in totals) < 3:
                got.add("trend_podium")
            if total >= PLUS_WEEK:
                got.add("trend_plus30")
            picked = [week_changes[p["id"]] for p in e.get("picks", []) if p["id"] in week_changes]
            if any(c >= ORACLE_CHANGE for c in picked):
                got.add("trend_oracle")
            if len(picked) == PICKS and all(c > 0 for c in picked):
                got.add("trend_allup")
            if total > 0:
                consecutive = previous.get(key) == _shift(week, -7)
                streak[key] = streak.get(key, 0) + 1 if consecutive else 1
                if streak[key] >= STREAK_WEEKS:
                    got.add("trend_streak")
            else:
                streak[key] = 0
            previous[key] = week
    for key, count in played.items():
        if count >= VETERAN_WEEKS:
            earned[key].add("trend_veteran")
    for key in nf.played_both(lineups or {}, weeks) & set(played):
        earned[key].add("both")
    return {key: nf.highest_tiers(ids, BADGE_TIERS) for key, ids in earned.items()}


def _week_changes(conn, weeks):
    """{week: {player id: change}} for every settled week, from its fixed baselines and stored games."""
    changes = {}
    for week, entries in weeks.items():
        if not any(e["finalTotal"] is not None for e in entries.values()):
            continue
        fixed = store.trend_baselines(conn, week)
        if not fixed:
            continue
        baselines, games = fixed[1], store.trend_games(conn, week)
        changes[week] = {
            pid: form_change([r["points"] for r in games.get(pid, {}).values() if r["played"]], b["baseline"])
            for pid, b in baselines.items()
        }
    return changes


def get_leaderboard():
    """Every player's settled weeks: total, best week, wins and badges."""
    with store.reading() as conn:
        weeks = store.all_trend_entries(conn)
        names = _names(conn)
        changes = _week_changes(conn, weeks)
    stats = {}
    for week, entries in weeks.items():
        done = {k: e for k, e in entries.items() if e["finalTotal"] is not None}
        best = max((e["finalTotal"] for e in done.values()), default=None)
        for key, e in done.items():
            s = stats.setdefault(key, {"weeks": 0, "total": 0.0, "best": None, "wins": 0})
            s["weeks"] += 1
            s["total"] = round(s["total"] + e["finalTotal"], 1)
            s["best"] = e["finalTotal"] if s["best"] is None else max(s["best"], e["finalTotal"])
            if len(done) >= 2 and e["finalTotal"] == best:
                s["wins"] += 1
    badges = _badges(weeks, changes, nf._load()["lineups"])
    rows = [
        {"player": names.get(key, key), **s, "badges": sorted(badges.get(key, set()), key=[b["id"] for b in BADGES].index)}
        for key, s in stats.items()
    ]
    rows.sort(key=lambda r: (-r["total"], r["player"].casefold()))
    return {"entries": nf._rank(rows, lambda r: r["total"]), "badges": BADGES, "currentWeek": current_week()}
