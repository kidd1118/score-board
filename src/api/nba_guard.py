"""Leave the NBA alone for a while once it starts refusing us.

When a client asks too often, cdn.nba.com answers every request with a 403 page
and stats.nba.com stops answering (timeouts). The cache only pauses one key for
ERROR_BACKOFF seconds, and there are many keys (the live board, each game's box
score, each date), so the server kept asking every minute and the block never
lifted.

install() wraps every nba_api request in its host's Gate (source_gate.py).
After a refusal from a host (HTTP 403 or 429, a body that isn't JSON, a timeout
or a dropped connection), no request goes to that host for BLOCK_START seconds,
doubling up to BLOCK_MAX while it keeps refusing; any answer that works ends
the pause. Meanwhile the cache serves the last good data. The two hosts are
paused separately, and the admin page can switch either off or pause it.
"""
import json
import logging

import requests
from nba_api.library import http as nba_http
from nba_api.live.nba.library.http import NBALiveHTTP

from cache import NBAUnavailable
from source_gate import Gate

BLOCK_START = 10 * 60
BLOCK_MAX = 2 * 60 * 60

log = logging.getLogger("nba")


class NBABlocked(NBAUnavailable):
    """The NBA refused us recently, or the source is off; nothing was sent."""


GATES = {
    "cdn.nba.com": Gate("cdn.nba.com", "NBA cdn.nba.com", BLOCK_START, BLOCK_MAX, NBABlocked),
    "stats.nba.com": Gate("stats.nba.com", "NBA stats.nba.com", BLOCK_START, BLOCK_MAX, NBABlocked),
}
_original = None


def _host(client):
    return "cdn.nba.com" if isinstance(client, NBALiveHTTP) else "stats.nba.com"


def _refused(response):
    if response._status_code in (403, 429):
        return f"HTTP {response._status_code}"
    try:
        json.loads(response.get_response())
    except (TypeError, ValueError):
        return "not JSON"
    return None


def _trip(gate, reason):
    minutes, count, error = gate.refused(reason)
    log.warning("%s refused us (%s); not asking it for %d minutes (%d requests in the last hour)",
                gate.name, reason, minutes, count)
    return error


def _guarded(self, *args, **kwargs):
    gate = GATES[_host(self)]
    gate.before()
    try:
        response = _original(self, *args, **kwargs)
    except (requests.Timeout, requests.ConnectionError) as e:
        raise _trip(gate, type(e).__name__) from e
    except Exception as e:
        gate.failed(type(e).__name__)
        raise
    reason = _refused(response)
    if reason:
        raise _trip(gate, reason)
    gate.ok()
    return response


def install():
    """Wrap nba_api's request method once; safe to call again."""
    global _original
    if _original is None:
        _original = nba_http.NBAHTTP.send_api_request
        nba_http.NBAHTTP.send_api_request = _guarded


def status():
    """For /status: per host, requests in the last hour and how long it is still left alone."""
    return {host: gate.status() for host, gate in GATES.items()}


def least_used(hosts=("cdn.nba.com", "stats.nba.com")):
    """The hosts in the order to ask them: ones not off or paused first, then the one
    asked least in the last hour. Callers that can use either host spread their
    requests this way instead of wearing one out."""
    return sorted(hosts, key=lambda host: GATES[host].load())


def reset():
    """Tests: forget every pause."""
    for gate in GATES.values():
        gate.reset()
