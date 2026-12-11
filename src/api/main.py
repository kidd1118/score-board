import datetime as dt
import logging
import os
import shutil
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask
from typing import Dict, Optional, Union

from pydantic import BaseModel
import nba_guard

nba_guard.install()  # before any NBA request: pause a host that refuses us

import nba_teams
import nba_players
import nba_games
import nba_fantasy
import weekly_trend
import prefetch
import admin
import store
import sources
from cache import describe

logging.basicConfig(level=logging.INFO)


@asynccontextmanager
async def lifespan(app):
    sources.load()  # saved source switches and refresh timing (admin page)
    prefetch.start()  # background NBA refresh; NBA_PREFETCH=0 turns it off
    yield
    prefetch.stop()


app = FastAPI(lifespan=lifespan)

# `npm run build` output. When it exists the backend also serves the site itself,
# so the whole app runs on one port (see scripts/serve.sh).
BUILD_DIR = Path(os.environ.get("FRONTEND_BUILD_DIR", Path(__file__).resolve().parents[2] / "build"))

@app.get("/status")
def get_status():
    """Background NBA refresh state, for checking the server is healthy."""
    return {"prefetch": prefetch.status()}

@app.get("/items/{item_id}")
def read_item(item_id: int, q: Union[str, None] = None):
    return {"item_id": item_id, "q": q}

@app.get("/team/")
def get_teams():
    return nba_teams.get_teams()

# must be declared before /team/{name}, or "standings" is treated as a team name
@app.get("/team/standings")
def get_standings():
    try:
        return nba_teams.get_standings()
    except Exception as e:
        raise HTTPException(status_code=502, detail=describe(e))

@app.get("/team/{team_id}/profile")
def get_team_profile(team_id: int):
    try:
        profile = nba_teams.get_team_profile(team_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=describe(e))
    if profile is None:
        raise HTTPException(status_code=404, detail="team not found")
    return profile

# team name: BOS
@app.get("/team/{name}")
def get_team(name: str):
    team = nba_teams.get_team(name)
    if team is None:
        raise HTTPException(status_code=404, detail="team not found")
    return team

# active: true = current players only, false = retired only, omit = all
@app.get("/player/")
def get_players(active: Union[bool, None] = None):
    players = nba_players.get_players(active)
    return {"players": players}

# Daily Fantasy facts for the player page: this season's fantasy points per game, today's price.
@app.get("/player/{player_id}/fantasy")
def get_player_fantasy(player_id: int):
    card = _nba(lambda: nba_fantasy.player_card(player_id))
    if card is None:
        raise HTTPException(status_code=404, detail="這位球員本季還沒出賽")
    return card

@app.get("/player/{player_id}/profile")
def get_player_profile(player_id: int):
    try:
        profile = nba_players.get_player_profile(player_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=describe(e))
    if profile is None:
        raise HTTPException(status_code=404, detail="player not found")
    return profile

@app.get("/player/{name}")
def get_player(name: str):
    players = nba_players.get_player(name)
    return {"players": players}

# date format: YYYY-MM-DD; omit for today's live scoreboard
@app.get("/games/")
def get_games(date: Union[str, None] = None):
    if date:
        try:
            date = dt.date.fromisoformat(date).isoformat()
        except ValueError:
            raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
    try:
        return nba_games.get_games(date)
    except Exception as e:
        raise HTTPException(status_code=502, detail=describe(e))


# One game's box score with fantasy points; declared after /games/ on purpose.
@app.get("/games/{date}/{game_id}")
def get_game_detail(date: str, game_id: str):
    date = _check_date(date)
    return _nba(lambda: nba_fantasy.get_game_detail(date, game_id))


def _check_date(date: str) -> str:
    try:
        return dt.date.fromisoformat(date).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")


class LineupIn(BaseModel):
    # slot (PG, SG, SF, PF, C, 6TH) -> player id, or null to leave empty
    slots: Dict[str, Optional[int]]


class UserIn(BaseModel):
    name: str


class PinLoginIn(BaseModel):
    name: str
    pin: str


class PinIn(BaseModel):
    # empty removes the PIN
    pin: str

class NoticesSeenIn(BaseModel):
    ids: list[int]

class TrendPicksIn(BaseModel):
    ids: list[int]


def _nba(fetch):
    """Run an NBA-backed call; rule violations become 400, NBA failures 502."""
    try:
        return fetch()
    except nba_fantasy.GameNotFound:
        raise HTTPException(status_code=404, detail="找不到這場比賽")
    except nba_fantasy.NameTaken as e:
        raise HTTPException(status_code=409, detail=str(e))
    except nba_fantasy.LineupError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=describe(e))


def _fantasy_user(name: str):
    found = nba_fantasy.find_user(name)
    if found is None:
        raise HTTPException(status_code=404, detail="找不到這位玩家")
    return found[0]


def _signed_in(token: Optional[str]):
    key = nba_fantasy.user_for_token(token)
    if key is None:
        raise HTTPException(status_code=401, detail="請先加入遊戲（金鑰無效或已失效）")
    return key


# Fantasy routes without a date must be declared before /fantasy/{date}/...
@app.post("/fantasy/users")
def register_fantasy_user(user: UserIn):
    return _nba(lambda: nba_fantasy.register(user.name))

@app.post("/fantasy/login")
def login_fantasy_user(login: PinLoginIn):
    """Sign in on another device with a nickname and its PIN; returns {name, token}."""
    try:
        return nba_fantasy.login_with_pin(login.name, login.pin)
    except nba_fantasy.LoginFailed as e:
        raise HTTPException(status_code=429 if e.locked else 401, detail=str(e))

@app.get("/fantasy/me")
def get_fantasy_me(x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return {"name": nba_fantasy.find_user_name(key), "hasPin": nba_fantasy.has_pin(key)}

@app.put("/fantasy/me/pin")
def set_fantasy_pin(body: PinIn, x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return _nba(lambda: nba_fantasy.set_pin(key, body.pin))

# A new token; the old one and its login links stop working on every device.
@app.post("/fantasy/me/token")
def reset_fantasy_token(x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return nba_fantasy.reset_token(key)

@app.patch("/fantasy/me")
def rename_fantasy_me(user: UserIn, x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return _nba(lambda: nba_fantasy.rename(key, user.name))

@app.get("/fantasy/me/notices")
def get_fantasy_notices(x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return nba_fantasy.get_notices(key)

@app.post("/fantasy/me/notices/seen")
def dismiss_fantasy_notices(body: NoticesSeenIn, x_fantasy_token: Optional[str] = Header(None)):
    key = _signed_in(x_fantasy_token)
    return nba_fantasy.dismiss_notices(key, body.ids)

# 週走勢 (weekly trend). {week} is a Monday, YYYY-MM-DD.
@app.get("/fantasy/trend/current")
def get_trend_current():
    return {"week": weekly_trend.current_week()}

@app.get("/fantasy/trend/leaderboard")
def get_trend_leaderboard():
    return _nba(weekly_trend.get_leaderboard)

@app.get("/fantasy/trend/{week}/pool")
def get_trend_pool(week: str):
    week = _check_date(week)
    return _nba(lambda: weekly_trend.get_pool(week))

@app.put("/fantasy/trend/{week}/picks")
def save_trend_picks(week: str, body: TrendPicksIn, x_fantasy_token: Optional[str] = Header(None)):
    week = _check_date(week)
    key = _signed_in(x_fantasy_token)
    return _nba(lambda: weekly_trend.save_picks(week, key, body.ids))

# Everyone's picks show once the week locks; before that only your own.
@app.get("/fantasy/trend/{week}")
def get_trend_week(week: str, x_fantasy_token: Optional[str] = Header(None)):
    week = _check_date(week)
    key = nba_fantasy.user_for_token(x_fantasy_token)
    return _nba(lambda: weekly_trend.get_week(week, key))

@app.get("/fantasy/salary")
def get_fantasy_salary():
    return nba_fantasy.salary_info()

# period: "week" (Monday-Sunday) or "month" around `date`; omit for every day
@app.get("/fantasy/leaderboard")
def get_fantasy_leaderboard(period: Optional[str] = None, date: Optional[str] = None):
    if period is not None and period not in nba_fantasy.PERIODS:
        raise HTTPException(status_code=400, detail="period must be week or month")
    if period:
        date = _check_date(date or dt.date.today().isoformat())
    return _nba(lambda: nba_fantasy.get_leaderboard(period, date))

@app.get("/fantasy/history/{name}")
def get_fantasy_history(name: str):
    key = _fantasy_user(name)
    return _nba(lambda: nba_fantasy.get_history(key))

@app.get("/fantasy/players/{name}/profile")
def get_fantasy_profile(name: str):
    key = _fantasy_user(name)
    return _nba(lambda: nba_fantasy.get_profile(key))

@app.get("/fantasy/{date}/pool")
def get_fantasy_pool(date: str):
    date = _check_date(date)
    return _nba(lambda: nba_fantasy.get_pool(date))

@app.get("/fantasy/{date}/leaderboard")
def get_fantasy_daily_leaderboard(date: str):
    date = _check_date(date)
    return _nba(lambda: nba_fantasy.get_daily_leaderboard(date))

@app.get("/fantasy/{date}/top")
def get_fantasy_top_players(date: str):
    date = _check_date(date)
    return _nba(lambda: nba_fantasy.get_top_players(date))

@app.get("/fantasy/{date}/game-leaders")
def get_fantasy_game_leaders(date: str):
    date = _check_date(date)
    return _nba(lambda: nba_fantasy.get_game_leaders(date))

# Anyone can look; picks whose game hasn't started are only shown to their owner.
@app.get("/fantasy/{date}/lineup/{name}")
def get_fantasy_lineup(date: str, name: str, x_fantasy_token: Optional[str] = Header(None)):
    date = _check_date(date)
    key = _fantasy_user(name)
    reveal = nba_fantasy.user_for_token(x_fantasy_token) == key
    return _nba(lambda: nba_fantasy.get_lineup(date, key, reveal))

# Fill every open slot with the best players by season average, within the salary cap.
@app.post("/fantasy/{date}/lineup/auto")
def auto_fantasy_lineup(date: str, x_fantasy_token: Optional[str] = Header(None)):
    date = _check_date(date)
    key = _signed_in(x_fantasy_token)
    return _nba(lambda: nba_fantasy.best_lineup(date, key))

@app.put("/fantasy/{date}/lineup")
def save_fantasy_lineup(date: str, lineup: LineupIn, x_fantasy_token: Optional[str] = Header(None)):
    date = _check_date(date)
    key = _signed_in(x_fantasy_token)
    return _nba(lambda: nba_fantasy.save_lineup(date, key, lineup.slots))



# ---------- admin (password in ADMIN_PASSWORD or data/admin_password) ----------

def _admin(x_admin_password: Optional[str] = Header(None)):
    try:
        admin.check(x_admin_password)
    except admin.AdminDenied as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@app.get("/admin/overview", dependencies=[Depends(_admin)])
def admin_overview():
    return admin.overview()

@app.get("/admin/users", dependencies=[Depends(_admin)])
def admin_users():
    return admin.users()

@app.patch("/admin/users/{name}", dependencies=[Depends(_admin)])
def admin_rename_user(name: str, user: UserIn):
    key = _fantasy_user(name)
    return _nba(lambda: nba_fantasy.rename(key, user.name))

@app.delete("/admin/users/{name}", dependencies=[Depends(_admin)])
def admin_delete_user(name: str):
    return admin.delete_user(_fantasy_user(name))

@app.post("/admin/users/{name}/login", dependencies=[Depends(_admin)])
def admin_login_token(name: str):
    return admin.login_token(_fantasy_user(name))

class MergeIn(BaseModel):
    # the main account that keeps everything
    into: str
    dryRun: bool = False


@app.post("/admin/users/{name}/merge", dependencies=[Depends(_admin)])
def admin_merge_user(name: str, body: MergeIn):
    source, target = _fantasy_user(name), _fantasy_user(body.into)
    try:
        return admin.merge_users(source, target, body.dryRun)
    except admin.MergeError as e:
        raise HTTPException(status_code=400, detail=str(e))

@app.delete("/admin/users/{name}/pin", dependencies=[Depends(_admin)])
def admin_clear_pin(name: str):
    return nba_fantasy.set_pin(_fantasy_user(name), "")

@app.post("/admin/resettle/{date}", dependencies=[Depends(_admin)])
def admin_resettle(date: str):
    date = _check_date(date)
    return _nba(lambda: admin.resettle(date))

@app.post("/admin/backup", dependencies=[Depends(_admin)])
def admin_backup():
    return {"name": store.backup().name, "backups": store.list_backups()}

# Data sources: status, switches, pauses and refresh timing.
class SourceSettingsIn(BaseModel):
    enabled: Optional[Dict[str, bool]] = None
    intervals: Optional[Dict[str, int]] = None

class SourcePauseIn(BaseModel):
    minutes: int

def _sources(action):
    try:
        return action()
    except sources.SettingsError as e:
        raise HTTPException(status_code=400, detail=str(e))

@app.get("/admin/sources", dependencies=[Depends(_admin)])
def admin_sources():
    return sources.view()

@app.put("/admin/sources/settings", dependencies=[Depends(_admin)])
def admin_source_settings(body: SourceSettingsIn):
    return _sources(lambda: sources.update(body.model_dump(exclude_none=True)))

@app.post("/admin/sources/refresh", dependencies=[Depends(_admin)])
def admin_sources_refresh():
    return sources.refresh()

@app.post("/admin/sources/{name}/pause", dependencies=[Depends(_admin)])
def admin_source_pause(name: str, body: SourcePauseIn):
    return _sources(lambda: sources.pause(name, body.minutes))

@app.post("/admin/sources/{name}/resume", dependencies=[Depends(_admin)])
def admin_source_resume(name: str):
    return _sources(lambda: sources.resume(name))

# A fresh copy of the database as a download; the temporary file is removed afterwards.
@app.get("/admin/backup/download", dependencies=[Depends(_admin)])
def admin_backup_download():
    folder = tempfile.mkdtemp(prefix="fantasy-backup-")
    name = f"fantasy-{time.strftime('%Y%m%d-%H%M%S')}.db"
    path = store.backup(Path(folder) / name)
    return FileResponse(
        path, filename=name, media_type="application/octet-stream",
        background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True),
    )


# Declared last so every API route above wins over a file with the same path.
class _Frontend(StaticFiles):
    """The built site. Hashed bundles under /static/ never change, so they're cached
    for good; everything else (index.html, changelog.json) is checked with the
    server every time, so a new deploy is picked up on the next load."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if path.startswith("static/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            response.headers["Cache-Control"] = "no-cache"
        return response


if (BUILD_DIR / "index.html").exists():
    app.mount("/", _Frontend(directory=BUILD_DIR, html=True), name="frontend")
else:
    @app.get("/")
    def root():
        return {"message": "Frontend not built; run `npm run build` to serve the site from here."}
