"""Administrator-defined per-URL request rules.

Two knobs per rule, both optional:

* ``limit``: per-execution request cap (the caller terminates at N+1).
* ``intervalMs``: minimum spacing between two requests. The reservation state
  is shared by every execution in the same Pod so concurrent runs cannot each
  keep their own clock.

State lives next to the trace spool: the per-execution counter in
``<spool>.rules.json`` and the Pod-shared throttle clock in ``<spool dir>/rate``.
Every I/O failure degrades to "no rule" so limits never break a request.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time

try:  # pragma: no cover - Windows has no fcntl
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

RULES_ENV = "MUAD_URL_REQUEST_RULES"
RULE_COUNTER_SUFFIX = ".rules.json"
RATE_DIR_NAME = "rate"
RESERVE_LOCK_NAME = "reserve.lock"
MAX_RULES = 50
MAX_LIMIT = 1_000_000
MAX_INTERVAL_MS = 60_000
MAX_STATE_BYTES = 1 << 20


class RuleVerdict:
    """Outcome of one admit(): abort with a rule, or wait before sending."""

    __slots__ = ("abort", "wait_seconds")

    def __init__(self, abort=None, wait_seconds=0.0):
        self.abort = abort
        self.wait_seconds = wait_seconds


def load_rules(raw=None):
    """Parse MUAD_URL_REQUEST_RULES; malformed entries are dropped."""
    if raw is None:
        raw = os.environ.get(RULES_ENV, "")
    if not raw:
        return []
    try:
        items = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(items, list):
        return []
    rules = []
    seen = set()
    for item in items[:MAX_RULES]:
        if not isinstance(item, dict):
            continue
        match = item.get("match")
        path = item.get("path")
        limit = item.get("limit", 0)
        interval_ms = item.get("intervalMs", 0)
        if match not in ("exact", "glob") or not isinstance(path, str):
            continue
        if not path.startswith("/") or len(path) > 512 or path != path.strip():
            continue
        if not isinstance(limit, int) or isinstance(limit, bool) or not 0 <= limit <= MAX_LIMIT:
            continue
        if not isinstance(interval_ms, int) or isinstance(interval_ms, bool) or not 0 <= interval_ms <= MAX_INTERVAL_MS:
            continue
        rule_id = _rule_id(match, path)
        if rule_id in seen:
            continue
        seen.add(rule_id)
        rules.append({
            "id": rule_id,
            "match": match,
            "path": path,
            "limit": limit,
            "interval_ms": interval_ms,
        })
    return rules


def _rule_id(match, path):
    return hashlib.sha1(("%s\0%s" % (match, path)).encode("utf-8")).hexdigest()[:16]


def match_path(rule, path):
    if rule["match"] == "exact":
        return path == rule["path"]
    return _glob_regex(rule["path"]).match(path) is not None


_glob_cache = {}


def _glob_regex(pattern):
    cached = _glob_cache.get(pattern)
    if cached is not None:
        return cached
    parts = ["^"]
    for char in pattern:
        if char == "*":
            parts.append(".*")
        elif char == "?":
            parts.append(".")
        else:
            parts.append(re.escape(char))
    parts.append("$")
    compiled = re.compile("".join(parts))
    _glob_cache[pattern] = compiled
    return compiled


class RuleSet:
    """Evaluates the rules for one execution's recorder."""

    def __init__(self, rules, spool_path):
        self._rules = rules if spool_path else []
        self._counter_path = spool_path + RULE_COUNTER_SUFFIX if spool_path else ""
        self._rate_dir = os.path.join(os.path.dirname(spool_path), RATE_DIR_NAME) if spool_path else ""
        self._fallback_counts = {}
        self._fallback_next = {}
        self._fallback_waits = 0
        self._fallback_ms = 0

    @classmethod
    def from_env(cls, spool_path):
        rules = load_rules()
        if not rules:
            return None
        return cls(rules, spool_path)

    def admit(self, path):
        intervals = []
        for rule in self._rules:
            if not match_path(rule, path):
                continue
            if rule["limit"] > 0:
                count = self._bump_count(rule)
                if count is not None and count > rule["limit"]:
                    return RuleVerdict(abort=(rule, count))
            if rule["interval_ms"] > 0:
                intervals.append((rule, rule["interval_ms"] / 1000.0))
        return RuleVerdict(wait_seconds=self._reserve_all(intervals))

    # -- per-execution counters -------------------------------------------- #

    def _bump_count(self, rule):
        def update(state):
            key = "count:" + rule["id"]
            state[key] = int(state.get(key, 0) or 0) + 1
            return state[key]

        result = _with_locked_state(self._counter_path, update)
        if result is not None:
            return result
        key = rule["id"]
        count = self._fallback_counts.get(key, 0) + 1
        self._fallback_counts[key] = count
        return count

    # -- throttle totals ---------------------------------------------------- #

    def record_throttle(self, wait_seconds):
        """Accumulate one applied wait in the execution state file.

        One execution can span several exec processes; keeping the totals in
        the same locked file as the counters stops a later summary from
        overwriting the waits an earlier process already recorded.
        """
        wait_ms = int(wait_seconds * 1000)

        def update(state):
            state["throttleWaits"] = int(state.get("throttleWaits", 0) or 0) + 1
            state["throttleMs"] = int(state.get("throttleMs", 0) or 0) + wait_ms
            return state["throttleWaits"], state["throttleMs"]

        result = _with_locked_state(self._counter_path, update)
        if result is not None:
            self._fallback_waits, self._fallback_ms = result
        else:
            self._fallback_waits += 1
            self._fallback_ms += wait_ms

    def throttle_totals(self):
        """Cumulative (waits, ms) for this execution."""
        state = _read_locked_state(self._counter_path)
        if state is None:
            return self._fallback_waits, self._fallback_ms
        try:
            waits = int(state.get("throttleWaits", 0) or 0)
            wait_ms = int(state.get("throttleMs", 0) or 0)
        except (TypeError, ValueError):
            return self._fallback_waits, self._fallback_ms
        return max(waits, self._fallback_waits), max(wait_ms, self._fallback_ms)

    # -- Pod-shared throttle clock ----------------------------------------- #

    def _reserve_all(self, reservations):
        """Reserve one shared send time for every interval rule on this request.

        Rules keep separate clocks, but the request can only leave once. Each
        rule's clock must advance from that send time, not from the reservation
        time, otherwise a rule that did not have to wait lets the next request
        overtake the interval of a slower matching rule.
        """
        if not reservations:
            return 0.0
        lock_path = os.path.join(self._rate_dir, RESERVE_LOCK_NAME)

        def update(_state):
            now = time.time()
            paths = [self._rate_path(rule) for rule, _ in reservations]
            send_at = max([now] + [_read_next_at(path) for path in paths])
            for path, (_, interval) in zip(paths, reservations):
                _write_next_at(path, send_at + interval)
            return send_at - now

        result = _with_locked_state(lock_path, update)
        if result is not None:
            return max(0.0, result)
        now = time.time()
        send_at = max([now] + [self._fallback_next.get(rule["id"], 0.0) for rule, _ in reservations])
        for rule, interval in reservations:
            self._fallback_next[rule["id"]] = send_at + interval
        return max(0.0, send_at - now)

    def _rate_path(self, rule):
        return os.path.join(self._rate_dir, rule["id"] + ".rate.json")


def _read_next_at(path):
    state = _read_locked_state(path)
    if state is None:
        return 0.0
    try:
        return float(state.get("nextAt") or 0)
    except (TypeError, ValueError):
        return 0.0


def _write_next_at(path, next_at):
    _with_locked_state(path, lambda state: state.__setitem__("nextAt", next_at))


def _read_locked_state(path):
    """Read one JSON state file under a shared lock."""
    if not path or fcntl is None:
        return None
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_SH)
        except OSError:
            return None
        try:
            raw = os.read(fd, MAX_STATE_BYTES)
            state = json.loads(raw.decode("utf-8")) if raw else {}
        except (OSError, ValueError):
            return None
        return state if isinstance(state, dict) else None
    finally:
        os.close(fd)


def _with_locked_state(path, update):
    """Read-modify-write one JSON state file under an exclusive lock."""
    if not path or fcntl is None:
        return None
    try:
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, mode=0o700, exist_ok=True)
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
        except OSError:
            return None
        try:
            raw = os.read(fd, MAX_STATE_BYTES)
            try:
                state = json.loads(raw.decode("utf-8")) if raw else {}
            except ValueError:
                state = {}
            if not isinstance(state, dict):
                state = {}
            result = update(state)
            encoded = json.dumps(state, separators=(",", ":")).encode("utf-8")
            os.lseek(fd, 0, os.SEEK_SET)
            os.ftruncate(fd, 0)
            os.write(fd, encoded)
            return result
        except (OSError, ValueError):
            return None
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
    finally:
        os.close(fd)
