import json
import time

import pytest

from muad_skill_http import _rules, _trace


def test_load_rules_parses_valid_entries_and_drops_malformed():
    raw = json.dumps([
        {"match": "exact", "path": "/gateway/a/login", "limit": 5},
        {"match": "glob", "path": "/gateway/a/*", "intervalMs": 6000},
        {"match": "regex", "path": "/bad"},
        {"match": "exact", "path": "relative", "limit": 1},
        {"match": "exact", "path": "/neg", "limit": -1},
        {"match": "exact", "path": "/big", "intervalMs": 60001},
        "not-a-rule",
    ])

    rules = _rules.load_rules(raw)

    assert [(rule["match"], rule["path"], rule["limit"], rule["interval_ms"]) for rule in rules] == [
        ("exact", "/gateway/a/login", 5, 0),
        ("glob", "/gateway/a/*", 0, 6000),
    ]
    assert _rules.load_rules("") == []
    assert _rules.load_rules("not-json") == []


def test_match_path_supports_exact_and_glob():
    exact = {"match": "exact", "path": "/gateway/a/login"}
    glob = {"match": "glob", "path": "/gateway/a/*"}

    assert _rules.match_path(exact, "/gateway/a/login")
    assert not _rules.match_path(exact, "/gateway/a/login/extra")
    assert _rules.match_path(glob, "/gateway/a/login")
    assert _rules.match_path(glob, "/gateway/a/v1/{id}")
    assert not _rules.match_path(glob, "/gateway/b/login")


def test_rule_limit_counts_per_execution(tmp_path):
    spool = str(tmp_path / "exec-1.jsonl")
    rule = {"match": "exact", "path": "/gateway/a/login", "limit": 2, "interval_ms": 0}
    rules = _rules.RuleSet([{**rule, "id": "r1"}], spool)

    assert rules.admit("/gateway/a/login").abort is None
    assert rules.admit("/gateway/a/login").abort is None
    verdict = rules.admit("/gateway/a/login")

    assert verdict.abort is not None
    assert verdict.abort[1] == 3, "the abort reports the rejected attempt count"


def test_rule_interval_reserves_spacing_across_processes(tmp_path):
    spool = str(tmp_path / "exec-1.jsonl")
    rule = {"match": "glob", "path": "/gateway/a/*", "limit": 0, "interval_ms": 50}
    first = _rules.RuleSet([{**rule, "id": "r1"}], spool)
    second = _rules.RuleSet([{**rule, "id": "r1"}], spool)

    assert first.admit("/gateway/a/x").wait_seconds == 0.0
    waited = second.admit("/gateway/a/x").wait_seconds

    # The clock is shared through the Pod-level rate file, not per RuleSet.
    assert 0.0 < waited <= 0.06


def test_recorder_stops_before_the_rule_limit(monkeypatch, tmp_path):
    spool = str(tmp_path / "exec-1.jsonl")
    monkeypatch.setenv(_rules.RULES_ENV, json.dumps(
        [{"match": "glob", "path": "/gateway/a/*", "limit": 2}]
    ))
    terminated = []

    def fake_terminate(code):
        terminated.append(code)
        raise RuntimeError("terminated")

    monkeypatch.setattr(_trace, "_terminate", fake_terminate)
    recorder = _trace.TraceRecorder(spool, "exec-1", 0)

    recorder.admit("gw:8443", "GET", "/gateway/a/one")
    recorder.admit("gw:8443", "GET", "/gateway/a/two")
    with pytest.raises(RuntimeError):
        recorder.admit("gw:8443", "GET", "/gateway/a/three")

    assert terminated == [_trace.EXIT_REQUEST_LIMIT]
    abort = [json.loads(line) for line in open(spool, encoding="utf-8") if line.strip()]
    abort = [event for event in abort if event.get("kind") == "abort"]
    assert abort and abort[-1]["reason"] == "request_rule_limit"
    assert abort[-1]["rule"] == "/gateway/a/*"
    assert abort[-1]["limit"] == 2


def test_throttle_totals_survive_a_second_process(monkeypatch, tmp_path):
    spool = str(tmp_path / "exec-1.jsonl")
    monkeypatch.setenv(_rules.RULES_ENV, json.dumps(
        [{"match": "glob", "path": "/gateway/a/*", "intervalMs": 40}]
    ))
    monkeypatch.setattr(_trace.time, "sleep", lambda seconds: None)

    first = _trace.TraceRecorder(spool, "exec-1", 0)
    first.admit("gw:8443", "GET", "/gateway/a/one")
    first.admit("gw:8443", "GET", "/gateway/a/two")
    first.flush_summary()

    # A second exec process under the same execution must not reset the waits.
    second = _trace.TraceRecorder(spool, "exec-1", 0)
    second.flush_summary()

    summaries = [
        json.loads(line) for line in open(spool, encoding="utf-8")
        if line.strip() and json.loads(line).get("kind") == "summary"
    ]
    assert summaries[0]["throttleWaits"] == 1
    assert summaries[-1]["throttleWaits"] == 1
    assert summaries[-1]["throttleMs"] >= 30


def test_recorder_throttles_and_reports_waits(monkeypatch, tmp_path):
    spool = str(tmp_path / "exec-1.jsonl")
    monkeypatch.setenv(_rules.RULES_ENV, json.dumps(
        [{"match": "glob", "path": "/gateway/a/*", "intervalMs": 40}]
    ))
    slept = []
    monkeypatch.setattr(_trace.time, "sleep", lambda seconds: slept.append(seconds))
    recorder = _trace.TraceRecorder(spool, "exec-1", 0)

    recorder.admit("gw:8443", "GET", "/gateway/a/one")
    recorder.admit("gw:8443", "GET", "/gateway/a/two")
    recorder.flush_summary()

    assert len(slept) == 1 and 0.0 < slept[0] <= 0.05
    summary = [json.loads(line) for line in open(spool, encoding="utf-8") if line.strip()][-1]
    assert summary["kind"] == "summary"
    assert summary["throttleWaits"] == 1
    assert summary["throttleMs"] >= 30


def test_load_rules_drops_duplicate_match_and_path():
    raw = json.dumps([
        {"match": "exact", "path": "/a", "limit": 2},
        {"match": "exact", "path": "/a", "limit": 3},
        {"match": "glob", "path": "/a", "intervalMs": 10},
    ])

    assert [(rule["match"], rule["path"], rule["limit"], rule["interval_ms"])
            for rule in _rules.load_rules(raw)] == [
        ("exact", "/a", 2, 0),
        ("glob", "/a", 0, 10),
    ]


def test_matching_interval_rules_reserve_the_same_send_time(monkeypatch, tmp_path):
    now = [1000.0]
    monkeypatch.setattr(_rules.time, "time", lambda: now[0])
    spool = str(tmp_path / "exec-1.jsonl")
    rules = _rules.RuleSet([
        {"id": "exact", "match": "exact", "path": "/api/slow", "limit": 0, "interval_ms": 5000},
        {"id": "glob", "match": "glob", "path": "/api/*", "limit": 0, "interval_ms": 5000},
    ], spool)

    assert rules.admit("/api/slow").wait_seconds == 0.0
    assert rules.admit("/api/slow").wait_seconds == pytest.approx(5.0)
    # The second request is sent at 1005, so both clocks start there; the next
    # call must wait until 1010 even though only the glob rule matches it.
    assert rules.admit("/api/other").wait_seconds == pytest.approx(10.0)
