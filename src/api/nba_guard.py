"""Leave the NBA alone for a while once it starts refusing us.

When a client asks too often, cdn.nba.com answers every request with a 403 page
and stats.nba.com stops answering (timeouts). The cache only pauses one key for
ERROR_BACKOFF seconds, and there are many keys (the live board, each game's box
score, each date), so the server kept asking every minute and the block never
lifted.

install() wraps every nba_api request. After a refusal from a host (HTTP 403 or
429, a body that isn't JSON, a timeout or a dropped connection), no request goes
to that host for BLOCK_START seconds, doubling up to BLOCK_MAX while it keeps
refusing; any answer that works ends the pause. Meanwhile the cache serves the
last good data. The two hosts are paused separately. /status shows both.
"""
import collections
import json
import logging
import threading
import time

import requests
from nba_api.library import http as nba_http
from nba_api.live.nba.library.http import NBALiveHTTP

from cache import NBAUnavailable

BLOCK_START = 10 * 60
BLOCK_MAX = 2 * 60 * 60
HOUR = 60 * 60

log = logging.getLogger("nba")

_lock = threading.Lock()
_hosts = {
    name: {"until": 0.0, "seconds": 0, "recent": collections.deque()}
    for name in ("cdn.nba.com", "stats.nba.com")
}
_original = None


class NBABlocked(NBAUnavailable):
    """The NBA refused us recently; nothing was sent."""


def _host(client):
    return "cdn.nba.com" if isinstance(client, NBALiveHTTP) else "stats.nba.com"


def _forget_old(state, now):
    while state["recent"] and state["recent"][0] < now - HOUR:
        state["recent"].popleft()


def _refused(response):
    if response._status_code in (403, 429):
        return f"HTTP {response._status_code}"
    try:
        json.loads(response.get_response())
    except (TypeError, ValueError):
        return "not JSON"
    return None


def _trip(host, reason):
    with _lock:
        state = _hosts[host]
        state["seconds"] = min(BLOCK_MAX, state["seconds"] * 2 or BLOCK_START)
        state["until"] = time.monotonic() + state["seconds"]
        minutes, count = state["seconds"] // 60, len(state["recent"])
    log.warning("%s refused us (%s); not asking it for %d minutes (%d requests in the last hour)",
                host, reason, minutes, count)
    return NBABlocked(f"NBA 伺服器暫時拒絕這台伺服器的連線，{minutes} 分鐘後再試")


def _guarded(self, *args, **kwargs):
    host = _host(self)
    now = time.monotonic()
    with _lock:
        state = _hosts[host]
        if now < state["until"]:
            minutes = int(state["until"] - now) // 60 + 1
            raise NBABlocked(f"NBA 伺服器暫時拒絕這台伺服器的連線，{minutes} 分鐘後再試")
        state["recent"].append(now)
        _forget_old(state, now)
    try:
        response = _original(self, *args, **kwargs)
    except (requests.Timeout, requests.ConnectionError) as e:
        raise _trip(host, type(e).__name__) from e
    reason = _refused(response)
    if reason:
        raise _trip(host, reason)
    with _lock:
        state["seconds"] = 0
    return response


def install():
    """Wrap nba_api's request method once; safe to call again."""
    global _original
    if _original is None:
        _original = nba_http.NBAHTTP.send_api_request
        nba_http.NBAHTTP.send_api_request = _guarded


def status():
    """For /status: per host, requests in the last hour and how long it is still left alone."""
    now = time.monotonic()
    with _lock:
        out = {}
        for host, state in _hosts.items():
            _forget_old(state, now)
            out[host] = {"requestsLastHour": len(state["recent"]),
                         "blockedForSeconds": max(0, int(state["until"] - now))}
        return out


def least_used(hosts=("cdn.nba.com", "stats.nba.com")):
    """The hosts in the order to ask them: ones not paused first, then the one asked
    least in the last hour. Callers that can use either host spread their requests
    this way instead of wearing one out."""
    now = time.monotonic()
    with _lock:
        def key(host):
            state = _hosts[host]
            _forget_old(state, now)
            return (now < state["until"], len(state["recent"]))
        return sorted(hosts, key=key)


def reset():
    """Tests: forget every pause."""
    with _lock:
        for state in _hosts.values():
            state.update(until=0.0, seconds=0)
            state["recent"].clear()
