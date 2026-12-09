"""Data sources and refresh timing, as the admin page sees and controls them.

The admin page can, per source (ESPN, cdn.nba.com, stats.nba.com):
- see requests in the last hour, the last good answer, the last error and
  whether it is paused (by a refusal or by hand)
- switch it off (saved, survives restarts), pause it for some minutes or end a
  pause now (not saved: a restart forgets pauses)

and change how often the background job refreshes (saved). Settings live in the
`settings` table under "sources" and are applied at startup and on every save.
"""
import logging

import espn
import nba_games
import nba_guard
import prefetch
import store

log = logging.getLogger("nba")

KEY = "sources"

# What each source feeds, for the admin page.
SOURCES = {
    "espn": {
        "gate": espn.GATE,
        "uses": "進行中比賽的比分與 box score（比 NBA 快幾分鐘）、B2B 標籤與改期比對用的賽程、傷兵備援",
    },
    "cdn.nba.com": {
        "gate": nba_guard.GATES["cdn.nba.com"],
        "uses": "今天的比分看板、box score（進行中與已結束）",
    },
    "stats.nba.com": {
        "gate": nba_guard.GATES["stats.nba.com"],
        "uses": "其他日期的賽程、box score 備援、球員與季平均、逐場紀錄、整季賽程（身價調整與 Weekly Trends）",
    },
}

# Refresh timing, in seconds: (default, lowest, highest, label).
INTERVALS = {
    "liveInterval": (60, 30, 600, "有比賽進行時，比分看板多久刷新一次"),
    "idleInterval": (60, 30, 1800, "沒有比賽進行時，背景多久檢查一次"),
    "liveBoxInterval": (60, 30, 1800, "進行中比賽的 box score，每場多久抓一次"),
    "espnLiveTtl": (30, 15, 600, "ESPN 比分多久重抓一次"),
}


class SettingsError(ValueError):
    """Bad input from the admin page; the message is shown there."""


def defaults():
    return {
        "enabled": {name: True for name in SOURCES},
        "intervals": {key: spec[0] for key, spec in INTERVALS.items()},
    }


def _saved():
    with store.reading() as conn:
        saved = store.get_setting(conn, KEY) or {}
    settings = defaults()
    for name, on in (saved.get("enabled") or {}).items():
        if name in SOURCES:
            settings["enabled"][name] = bool(on)
    for key, value in (saved.get("intervals") or {}).items():
        if key in INTERVALS:
            low, high = INTERVALS[key][1:3]
            settings["intervals"][key] = min(high, max(low, int(value)))
    return settings


def _apply(settings):
    for name, spec in SOURCES.items():
        spec["gate"].enabled = settings["enabled"][name]
    i = settings["intervals"]
    prefetch.LIVE_INTERVAL = i["liveInterval"]
    prefetch.IDLE_INTERVAL = i["idleInterval"]
    prefetch.LIVE_BOX_INTERVAL = i["liveBoxInterval"]
    espn.LIVE_TTL = i["espnLiveTtl"]
    # Visitors are served the board the prefetcher keeps; keep it until the next round.
    if prefetch.enabled():
        nba_games.LIVE_TTL = max(prefetch.WARM_TTL, i["liveInterval"] + 30)


def load():
    """At startup: apply the saved settings."""
    try:
        _apply(_saved())
    except Exception as e:  # never keep the server from starting over settings
        log.warning("source settings not applied: %s", e)


def view():
    settings = _saved()
    return {
        "sources": [
            {**spec["gate"].status(), "uses": spec["uses"]}
            for spec in SOURCES.values()
        ],
        "settings": settings,
        "intervals": [
            {"key": key, "default": d, "min": low, "max": high, "label": label}
            for key, (d, low, high, label) in INTERVALS.items()
        ],
        "prefetch": prefetch.status(),
    }


def update(changes):
    """Save changes to `enabled` and/or `intervals`, then apply them."""
    settings = _saved()
    for name, on in (changes.get("enabled") or {}).items():
        if name not in SOURCES:
            raise SettingsError(f"沒有這個資料來源：{name}")
        settings["enabled"][name] = bool(on)
    for key, value in (changes.get("intervals") or {}).items():
        if key not in INTERVALS:
            raise SettingsError(f"沒有這個設定：{key}")
        _, low, high, label = INTERVALS[key]
        try:
            value = int(value)
        except (TypeError, ValueError):
            raise SettingsError(f"{label}要填秒數") from None
        if not low <= value <= high:
            raise SettingsError(f"{label}要在 {low} 到 {high} 秒之間")
        settings["intervals"][key] = value
    if not any(settings["enabled"][n] for n in ("cdn.nba.com", "stats.nba.com")):
        raise SettingsError("NBA 的兩個來源不能同時停用，不然網站就沒有資料了")
    with store.writing() as conn:
        store.put_setting(conn, KEY, settings)
    _apply(settings)
    log.info("source settings changed: %s", settings)
    return view()


def pause(name, minutes):
    gate = _gate(name)
    try:
        minutes = int(minutes)
    except (TypeError, ValueError):
        raise SettingsError("暫停時間要填分鐘數") from None
    if not 1 <= minutes <= 24 * 60:
        raise SettingsError("暫停時間要在 1 到 1440 分鐘之間")
    gate.pause(minutes * 60)
    log.info("%s paused from the admin page for %d minutes", name, minutes)
    return view()


def resume(name):
    _gate(name).resume()
    log.info("%s resumed from the admin page", name)
    prefetch.wake()
    return view()


def refresh():
    """Run the next background round now."""
    prefetch.wake()
    return view()


def _gate(name):
    if name not in SOURCES:
        raise SettingsError(f"沒有這個資料來源：{name}")
    return SOURCES[name]["gate"]
