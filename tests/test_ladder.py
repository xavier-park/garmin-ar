import json
import math
from pathlib import Path

from r10.flight import YARDS_PER_METER
from r10.ladder import LadderConfig, LadderManager, generate_targets, score_points
from r10.tracer import LiveBroker, TracerApp


def test_config_defaults_and_clamping():
    default = LadderConfig.from_dict({})
    assert default.min_yd == 20
    assert default.max_yd == 60
    assert default.rungs == 9
    assert default.order == "random"
    assert default.tolerance_yd == 3.0
    assert default.mode == "ladder"
    assert default.metric == "carry"
    assert default.check_offline is False
    assert default.seed is None

    clamped_low = LadderConfig.from_dict(
        {
            "min_yd": 1,
            "max_yd": 3,
            "rungs": 0,
            "tolerance_yd": 0.1,
            "order": "bogus",
            "mode": "unknown",
            "metric": "spin",
            "seed": "",
        }
    )
    assert clamped_low.min_yd == 5
    assert clamped_low.max_yd == 6  # clamped > min_yd
    assert clamped_low.rungs == 1
    assert clamped_low.tolerance_yd == 0.5
    assert clamped_low.order == "random"
    assert clamped_low.mode == "ladder"
    assert clamped_low.metric == "carry"
    assert clamped_low.seed is None

    clamped_high = LadderConfig.from_dict(
        {"min_yd": 500, "max_yd": 999, "rungs": 100, "tolerance_yd": 50.0, "seed": "42"}
    )
    assert clamped_high.min_yd == 250
    assert clamped_high.max_yd == 350
    assert clamped_high.rungs == 25
    assert clamped_high.tolerance_yd == 20.0
    assert clamped_high.seed == 42


def test_random_targets_stratified_unique_and_spaced():
    for seed in range(25):
        cfg = LadderConfig(min_yd=20, max_yd=60, rungs=9, order="random", seed=seed)
        targets = generate_targets(cfg)
        assert len(targets) == 9
        assert all(isinstance(t, int) and 20 <= t <= 60 for t in targets)
        # Unique yardages since span (41) >= rungs (9)
        assert len(set(targets)) == 9
        # Stratified across range: low band, mid band, and high band all represented
        assert min(targets) <= 25
        assert max(targets) >= 55
        # No back-to-back targets closer than 3 yd
        for a, b in zip(targets, targets[1:], strict=False):
            assert abs(a - b) >= 3

    # Deterministic with same seed
    t1 = generate_targets(LadderConfig(seed=123))
    t2 = generate_targets(LadderConfig(seed=123))
    assert t1 == t2

    # Narrow range where span < rungs still terminates cleanly and balances values
    narrow = generate_targets(LadderConfig(min_yd=20, max_yd=21, rungs=4, order="random", seed=7))
    assert len(narrow) == 4
    assert sorted(narrow) == [20, 20, 21, 21]
    assert narrow in ([20, 21, 20, 21], [21, 20, 21, 20])


def test_ascending_and_descending_targets():
    asc = generate_targets(LadderConfig(min_yd=20, max_yd=60, rungs=9, order="ascending"))
    assert asc == [20, 25, 30, 35, 40, 45, 50, 55, 60]

    desc = generate_targets(LadderConfig(min_yd=20, max_yd=60, rungs=9, order="descending"))
    assert desc == [60, 55, 50, 45, 40, 35, 30, 25, 20]

    single = generate_targets(LadderConfig(min_yd=20, max_yd=60, rungs=1, order="ascending"))
    assert single == [40]


def test_ladder_mode_advancement_and_completion(tmp_path: Path):
    history_file = tmp_path / "ladder_history.json"
    mgr = LadderManager(history_path=history_file)

    idle = mgr.state_dict()
    assert idle == {
        "active": False,
        "status": "idle",
        "current_target_yd": None,
        "current_target_m": None,
        "rungs": [],
        "stats": None,
        "last_result": None,
        "history": [],
    }
    assert mgr.record_shot("s0", "Idle Shot", 40.0, 42.0, 0.0) is None

    state = mgr.start(
        {
            "min_yd": 20,
            "max_yd": 40,
            "rungs": 3,
            "order": "ascending",
            "tolerance_yd": 3.0,
            "mode": "ladder",
            "metric": "carry",
        }
    )
    assert state["active"] is True
    assert state["id"].startswith("ladder-")
    assert state["status"] == "playing"
    assert state["current_index"] == 0
    assert state["current_target_yd"] == 20
    assert state["current_target_m"] == round(20 / YARDS_PER_METER, 2)
    assert [r["target_yd"] for r in state["rungs"]] == [20, 30, 40]
    assert [r["status"] for r in state["rungs"]] == ["active", "pending", "pending"]

    # Miss on rung 0 (20 yd target, 25 yd carry): stays active on rung 0
    s1 = mgr.record_shot("s1", "Miss Long", carry_yd=25.0, total_yd=27.0, offline_yd=0.0)
    assert s1 is not None
    assert s1["current_index"] == 0
    assert s1["rungs"][0]["status"] == "active"
    assert len(s1["rungs"][0]["attempts"]) == 1
    assert s1["last_result"]["hit"] is False
    assert s1["last_result"]["advanced"] is False
    assert s1["last_result"]["completed"] is False
    assert s1["last_result"]["error_yd"] == 5.0
    assert s1["stats"]["streak"] == 0

    # Hit on rung 0 (bullseye right at 20.2 yd): clears rung 0 and advances to rung 1
    s2 = mgr.record_shot("s2", "Pin High", carry_yd=20.2, total_yd=22.0, offline_yd=0.1)
    assert s2 is not None
    assert s2["current_index"] == 1
    assert s2["current_target_yd"] == 30
    assert s2["rungs"][0]["status"] == "cleared"
    assert s2["rungs"][1]["status"] == "active"
    assert s2["last_result"]["hit"] is True
    assert s2["last_result"]["bullseye"] is True
    assert s2["last_result"]["points"] == 100
    assert s2["last_result"]["advanced"] is True
    assert s2["rungs"][0]["best_proximity_yd"] == round(math.hypot(0.2, 0.1), 2)

    # Hit rung 1 and rung 2 to complete the session
    s3 = mgr.record_shot("s3", "30yd Hit", carry_yd=31.0, total_yd=33.0, offline_yd=0.0)
    assert s3 is not None and s3["current_index"] == 2
    s4 = mgr.record_shot("s4", "40yd Hit", carry_yd=38.0, total_yd=41.0, offline_yd=0.0)
    assert s4 is not None
    assert s4["status"] == "completed"
    assert s4["current_target_yd"] is None
    assert s4["current_target_m"] is None
    assert s4["last_result"]["completed"] is True
    assert s4["stats"]["rungs_cleared"] == 3
    assert s4["stats"]["total_shots"] == 4
    assert s4["stats"]["hits"] == 3
    assert s4["stats"]["hit_rate_pct"] == 75.0
    assert s4["stats"]["streak"] == 3
    assert s4["stats"]["best_streak"] == 3
    assert len(s4["history"]) == 1
    assert history_file.is_file()

    # Completed session ignores additional shots
    assert mgr.is_active is False
    assert mgr.record_shot("s5", "Extra", carry_yd=40.0, total_yd=42.0, offline_yd=0.0) is None


def test_combine_mode_always_advances(tmp_path: Path):
    mgr = LadderManager(history_path=tmp_path / "hist.json")
    mgr.start(
        {
            "min_yd": 20,
            "max_yd": 40,
            "rungs": 3,
            "order": "ascending",
            "tolerance_yd": 2.0,
            "mode": "combine",
        }
    )

    # Rung 0 (20 yd): miss -> marked "missed", advances to rung 1
    s1 = mgr.record_shot("c1", "Short", carry_yd=15.0, total_yd=17.0, offline_yd=0.0)
    assert s1 is not None
    assert s1["rungs"][0]["status"] == "missed"
    assert s1["current_index"] == 1
    assert s1["last_result"]["hit"] is False
    assert s1["last_result"]["advanced"] is True

    # Rung 1 (30 yd): hit -> marked "cleared", advances to rung 2
    s2 = mgr.record_shot("c2", "Good", carry_yd=30.5, total_yd=32.0, offline_yd=0.0)
    assert s2 is not None
    assert s2["rungs"][1]["status"] == "cleared"
    assert s2["current_index"] == 2

    # Rung 2 (40 yd): miss -> marked "missed", completes session
    s3 = mgr.record_shot("c3", "Long", carry_yd=46.0, total_yd=49.0, offline_yd=0.0)
    assert s3 is not None
    assert s3["rungs"][2]["status"] == "missed"
    assert s3["status"] == "completed"
    assert s3["stats"]["rungs_cleared"] == 1
    assert s3["stats"]["total_shots"] == 3
    assert s3["stats"]["hits"] == 1
    assert len(s3["history"]) == 1


def test_carry_vs_total_and_offline_check(tmp_path: Path):
    # Metric = total vs carry
    mgr_total = LadderManager(history_path=tmp_path / "h1.json")
    mgr_total.start(
        {
            "min_yd": 30,
            "max_yd": 40,
            "rungs": 2,
            "order": "ascending",
            "tolerance_yd": 2.0,
            "metric": "total",
            "check_offline": False,
        }
    )
    # Carry is 25 (miss if carry), Total is 30.5 (hit because metric="total")
    st = mgr_total.record_shot("t1", "Chip & Run", carry_yd=25.0, total_yd=30.5, offline_yd=8.0)
    assert st is not None
    assert st["last_result"]["actual_yd"] == 30.5
    assert st["last_result"]["error_yd"] == 0.5
    # With check_offline=False, offline_yd=8.0 still counts as a distance-window hit
    assert st["last_result"]["hit"] is True
    assert st["last_result"]["proximity_yd"] == round(math.hypot(0.5, 8.0), 2)
    assert st["last_result"]["proximity_ft"] == round(math.hypot(0.5, 8.0) * 3.0, 1)

    # Now with check_offline=True (2D radial circle <= tolerance_yd)
    mgr_2d = LadderManager(history_path=tmp_path / "h2.json")
    mgr_2d.start(
        {
            "min_yd": 30,
            "max_yd": 40,
            "rungs": 2,
            "order": "ascending",
            "tolerance_yd": 3.0,
            "metric": "carry",
            "check_offline": True,
        }
    )
    # Distance error is 0, but offline is 4.0 -> radial proximity = 4.0 > 3.0 -> MISS
    miss_2d = mgr_2d.record_shot("r1", "Push", carry_yd=30.0, total_yd=32.0, offline_yd=4.0)
    assert miss_2d is not None
    assert miss_2d["last_result"]["hit"] is False
    assert miss_2d["current_index"] == 0

    # Distance error 2.0, offline 2.0 -> radial proximity = 2.83 <= 3.0 -> HIT
    hit_2d = mgr_2d.record_shot("r2", "Dialed", carry_yd=32.0, total_yd=34.0, offline_yd=2.0)
    assert hit_2d is not None
    assert hit_2d["last_result"]["hit"] is True
    assert hit_2d["current_index"] == 1


def test_stats_bias_streaks_and_points_math(tmp_path: Path):
    # Points curve sanity checks
    assert score_points(0.0, 3.0) == 100
    assert score_points(0.35, 3.0) == 100
    assert score_points(1.0, 3.0) > score_points(3.0, 3.0) > score_points(8.0, 3.0) >= 0

    mgr = LadderManager(history_path=tmp_path / "stats.json")
    mgr.start(
        {
            "min_yd": 20,
            "max_yd": 50,
            "rungs": 4,
            "order": "ascending",
            "tolerance_yd": 3.0,
            "mode": "combine",
        }
    )
    # Targets: 20, 30, 40, 50
    s1 = mgr.record_shot("1", "S1", 21.0, 22.0, 0.0)  # err +1, prox 1.0, hit (streak 1)
    s2 = mgr.record_shot("2", "S2", 29.0, 30.0, 0.0)  # err -1, prox 1.0, hit (streak 2)
    s3 = mgr.record_shot("3", "S3", 34.0, 36.0, 0.0)  # err -6, prox 6.0, miss (streak 0)
    s4 = mgr.record_shot("4", "S4", 48.0, 50.0, 0.0)  # err -2, prox 2.0, hit (streak 1)
    assert s1 and s2 and s3 and s4

    stats = s4["stats"]
    assert stats["total_shots"] == 4
    assert stats["hits"] == 3
    assert stats["hit_rate_pct"] == 75.0
    assert stats["streak"] == 1
    assert stats["best_streak"] == 2
    assert stats["avg_error_yd"] == -2.0  # (+1 - 1 - 6 - 2) / 4
    assert stats["avg_proximity_yd"] == 2.5  # (1 + 1 + 6 + 2) / 4
    assert stats["avg_proximity_ft"] == 7.5
    expected_pts = sum(
        s["last_result"]["points"] for s in (s1, s2, s3, s4) if s["last_result"] is not None
    )
    assert stats["total_points"] == expected_pts


def test_skip_end_and_history_persistence(tmp_path: Path):
    hist_path = tmp_path / "nested" / "ladder_history.json"
    mgr = LadderManager(history_path=hist_path)

    # Complete 22 quick 1-rung games via skip to verify 20-entry cap and persistence
    for i in range(22):
        mgr.start({"min_yd": 20 + i, "max_yd": 30 + i, "rungs": 1, "order": "ascending"})
        done = mgr.skip_rung()
        assert done["status"] == "completed"
        assert done["rungs"][0]["status"] == "skipped"

    assert len(mgr.state_dict()["history"]) == 20
    # Reload in a fresh manager instance
    mgr2 = LadderManager(history_path=hist_path)
    loaded_history = mgr2.state_dict()["history"]
    assert len(loaded_history) == 20
    # Most recent session first
    assert loaded_history[0]["config"]["min_yd"] == 41

    # End returns idle state while preserving history
    mgr2.start({"rungs": 2})
    assert mgr2.is_active is True
    ended = mgr2.end()
    assert ended["active"] is False
    assert ended["status"] == "idle"
    assert len(ended["history"]) == 20
    assert mgr2.is_active is False

    # Corrupt JSON file is gracefully ignored
    bad_path = tmp_path / "corrupt.json"
    bad_path.write_text("{not valid json", encoding="utf-8")
    mgr_bad = LadderManager(history_path=bad_path)
    assert mgr_bad.state_dict()["history"] == []


def test_tracer_app_game_routes_and_sse_broadcasts(tmp_path: Path):
    broker = LiveBroker(mode="offline", detail="Test")
    game_mgr = LadderManager(history_path=tmp_path / "api_hist.json")
    app = TracerApp([], broker=broker, game_manager=game_mgr)
    sub = broker.subscribe()

    # Initial /api/shots, /api/health, /api/game/state reflect idle game
    status, _, raw_shots = app.handle_get("/api/shots")
    assert status == 200
    shots_payload = json.loads(raw_shots.decode("utf-8"))
    assert shots_payload["game"]["active"] is False

    status, _, raw_health = app.handle_get("/api/health")
    assert status == 200
    health = json.loads(raw_health.decode("utf-8"))
    assert health["game_active"] is False
    assert health["game_shots"] == 0

    status, _, raw_state = app.handle_get("/api/game/state")
    assert status == 200
    assert json.loads(raw_state.decode("utf-8"))["status"] == "idle"

    # Posting a shot while idle returns 400
    status, err = app.handle_post("/api/game/shot", {"carry_yd": 30.0})
    assert status == 400
    assert "error" in err

    # Start a 3-rung ascending game
    status, started = app.handle_post(
        "/api/game/start",
        {"min_yd": 20, "max_yd": 40, "rungs": 3, "order": "ascending", "tolerance_yd": 3.0},
    )
    assert status == 200
    assert started["active"] is True
    assert started["current_target_yd"] == 20

    # Direct metric payload
    status, after_s1 = app.handle_post(
        "/api/game/shot",
        {
            "shot_id": "m1",
            "label": "Pitch 1",
            "carry_yd": 20.5,
            "total_yd": 22.0,
            "offline_yd": 0.4,
        },
    )
    assert status == 200
    assert after_s1["current_index"] == 1
    assert after_s1["last_result"]["hit"] is True

    # Nested flight.metrics payload
    status, after_s2 = app.handle_post(
        "/api/game/shot",
        {
            "id": "m2",
            "label": "Pitch 2",
            "flight": {"metrics": {"carry_yd": 31.0, "total_yd": 33.5, "offline_yd": -0.5}},
        },
    )
    assert status == 200
    assert after_s2["current_index"] == 2

    # Missing carry_yd returns 400
    status, bad_shot = app.handle_post("/api/game/shot", {"label": "Missing"})
    assert status == 400
    assert "error" in bad_shot

    # /api/health reports active game and shot count
    status, _, raw_health2 = app.handle_get("/api/health")
    health2 = json.loads(raw_health2.decode("utf-8"))
    assert health2["game_active"] is True
    assert health2["game_shots"] == 2

    # Skip final rung -> completes
    status, skipped = app.handle_post("/api/game/skip", {})
    assert status == 200
    assert skipped["status"] == "completed"
    assert skipped["rungs"][2]["status"] == "skipped"

    # End game -> idle
    status, ended = app.handle_post("/api/game/end", {})
    assert status == 200
    assert ended["active"] is False
    assert ended["status"] == "idle"

    # All mutations broadcast "game" SSE events
    events = []
    while not sub.empty():
        events.append(sub.get_nowait())
    game_events = [payload for name, payload in events if name == "game"]
    assert len(game_events) == 5  # start, shot1, shot2, skip, end
    broker.unsubscribe(sub)


def test_live_r10_event_auto_scores_active_ladder(tmp_path: Path):
    broker = LiveBroker(mode="live", detail="Connected")
    game_mgr = LadderManager(history_path=tmp_path / "live_hist.json")
    app = TracerApp([], broker=broker, game_manager=game_mgr)
    sub = broker.subscribe()

    # Construct a realistic ~40-yard pitch shot
    pitch_event = {
        "t_ms": 5000.0,
        "shot": {
            "shot_id": 501,
            "ball": {
                "speed_mps": 21.0,
                "launch_angle_deg": 32.0,
                "launch_direction_deg": 0.0,
                "total_spin_rpm": 5200.0,
                "spin_axis_deg": 0.0,
            },
        },
    }

    # Start a game whose target matches the simulated pitch carry closely
    from r10.flight import simulate_shot

    expected_carry = simulate_shot(pitch_event["shot"]).metrics.carry_m * YARDS_PER_METER
    target = round(expected_carry)
    app.game.start(
        {
            "min_yd": target,
            "max_yd": target + 10,
            "rungs": 2,
            "order": "ascending",
            "tolerance_yd": 3.0,
        }
    )

    traced = broker.handle_r10_event(pitch_event, source="live.jsonl", app=app)
    assert traced is not None
    assert len(app.initial_traced) == 1

    # Ladder should have auto-scored and advanced to rung 1
    state = app.game.state_dict()
    assert state["stats"]["total_shots"] == 1
    assert state["stats"]["hits"] == 1
    assert state["current_index"] == 1
    assert state["last_result"]["hit"] is True
    assert state["last_result"]["shot_id"] == traced["id"]

    # Both "shot" and "game" events should be broadcast on the SSE broker
    events = []
    while not sub.empty():
        events.append(sub.get_nowait())
    names = [name for name, _ in events]
    assert "shot" in names
    assert "game" in names
    assert names.index("shot") < names.index("game")

    # When game is ended, subsequent live shots do NOT emit "game" events
    app.game.end()
    pitch_event_2 = {
        "t_ms": 9000.0,
        "shot": {**pitch_event["shot"], "shot_id": 502},
    }
    traced2 = broker.handle_r10_event(pitch_event_2, source="live.jsonl", app=app)
    assert traced2 is not None
    trailing = []
    while not sub.empty():
        trailing.append(sub.get_nowait())
    assert [name for name, _ in trailing] == ["shot"]
    broker.unsubscribe(sub)
