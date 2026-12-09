"""One data source's gate: counts requests, pauses after a refusal, and can be
switched off or paused from the admin page.

Every request to a source calls gate.before() first (raises while the source is
switched off or paused, so nothing is sent), then gate.ok() or gate.refused()
with the outcome. A refusal pauses the source for block_start seconds, doubling
up to block_max while it keeps refusing; an answer that works ends the pause.
"""
import collections
import threading
import time

HOUR = 60 * 60


class Gate:
    def __init__(self, name, label, block_start, block_max, error):
        self.name, self.label = name, label
        self.block_start, self.block_max = block_start, block_max
        self.error = error  # exception class raised while closed
        self.enabled = True
        self._lock = threading.Lock()
        self._until = 0.0  # time.monotonic() the pause ends
        self._seconds = 0  # length of the current automatic pause
        self._manual = False  # paused from the admin page
        self._recent = collections.deque()
        self._last_ok = None  # time.time()
        self._last_error = None  # (time.time(), text)

    def _forget_old(self, now):
        while self._recent and self._recent[0] < now - HOUR:
            self._recent.popleft()

    def before(self):
        """Raise instead of sending while the source is off or paused; else count the request."""
        now = time.monotonic()
        with self._lock:
            if not self.enabled:
                raise self.error(f"{self.label} 已在後台停用")
            if now < self._until:
                minutes = int(self._until - now) // 60 + 1
                if self._manual:
                    raise self.error(f"{self.label} 已在後台暫停，{minutes} 分鐘後恢復")
                raise self.error(f"{self.label} 暫時拒絕這台伺服器的連線，{minutes} 分鐘後再試")
            self._recent.append(now)
            self._forget_old(now)

    def ok(self):
        with self._lock:
            self._seconds = 0
            self._last_ok = time.time()

    def failed(self, reason):
        """A failure that isn't a refusal (a server error, say): remembered, no pause."""
        with self._lock:
            self._last_error = (time.time(), reason)

    def refused(self, reason):
        """The source refused us: pause it. Returns the exception to raise."""
        with self._lock:
            self._seconds = min(self.block_max, self._seconds * 2 or self.block_start)
            self._until = time.monotonic() + self._seconds
            self._manual = False
            self._last_error = (time.time(), f"拒絕連線（{reason}）")
            minutes, count = self._seconds // 60, len(self._recent)
        return minutes, count, self.error(f"{self.label} 暫時拒絕這台伺服器的連線，{minutes} 分鐘後再試")

    def resume(self):
        """Admin: end the pause now (automatic or manual); the backoff starts over."""
        with self._lock:
            self._until, self._seconds, self._manual = 0.0, 0, False

    def pause(self, seconds):
        """Admin: leave the source alone for `seconds`."""
        with self._lock:
            self._until = time.monotonic() + seconds
            self._manual = True

    def paused(self):
        with self._lock:
            return time.monotonic() < self._until

    def load(self):
        """(paused, requests in the last hour): sort key for picking the least used source."""
        now = time.monotonic()
        with self._lock:
            self._forget_old(now)
            return (not self.enabled or now < self._until, len(self._recent))

    def status(self):
        now = time.monotonic()
        with self._lock:
            self._forget_old(now)
            left = max(0, int(self._until - now))
            if not self.enabled:
                state = "disabled"
            elif left and self._manual:
                state = "paused"
            elif left:
                state = "blocked"
            else:
                state = "ok"
            return {
                "name": self.name,
                "label": self.label,
                "enabled": self.enabled,
                "state": state,
                "requestsLastHour": len(self._recent),
                "blockedForSeconds": left,
                "pauseSeconds": self._seconds,
                "lastOk": self._last_ok,
                "lastError": {"time": self._last_error[0], "message": self._last_error[1]} if self._last_error else None,
            }

    def reset(self):
        """Tests: forget everything."""
        with self._lock:
            self._until, self._seconds, self._manual = 0.0, 0, False
            self._recent.clear()
            self._last_ok = self._last_error = None
        self.enabled = True
