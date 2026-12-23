import json
from pathlib import Path

from r10.cli import main as cli_main
from r10.flight import YARDS_PER_METER, Environment, simulate_shot
from r10.tracer import (
    MAX_RETAINED_SHOTS,
    RECENT_SHOTS_FILENAME,
    CaptureWatcher,
    LiveBroker,
    TracerApp,
    compact_captures,
    discover_known_devices,
    load_shots_from_file,
    load_shots_from_paths,
    parse_uploaded_text,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_trackman_driver_and_iron_benchmarks():
    driver = simulate_shot(
        {
            "speed_mps": 74.7,
            "launch_angle_deg": 10.9,
            "launch_direction_deg": 0.0,
            "total_spin_rpm": 2686.0,
            "spin_axis_deg": 0.0,
        }
    )
    carry_yd = driver.metrics.carry_m * YARDS_PER_METER
    apex_yd = driver.metrics.apex_m * YARDS_PER_METER
    assert 260.0 <= carry_yd <= 285.0
    assert 26.0 <= apex_yd <= 38.0
    assert driver.metrics.total_m > driver.metrics.carry_m
    assert abs(driver.metrics.offline_m) < 0.05

    seven_iron = simulate_shot(
        {
            "speed_mps": 53.6,
            "launch_angle_deg": 16.3,
            "launch_direction_deg": 0.0,
            "total_spin_rpm": 7097.0,
            "spin_axis_deg": 0.0,
        }
    )
    i7_carry_yd = seven_iron.metrics.carry_m * YARDS_PER_METER
    assert 164.0 <= i7_carry_yd <= 182.0
    assert 42.0 <= seven_iron.metrics.landing_angle_deg <= 54.0


def test_spin_axis_curves_fade_right_and_draw_left():
    base = {
        "speed_mps": 60.0,
        "launch_angle_deg": 13.5,
        "launch_direction_deg": 0.0,
        "total_spin_rpm": 3200.0,
    }
    straight = simulate_shot({**base, "spin_axis_deg": 0.0})
    fade = simulate_shot({**base, "spin_axis_deg": 12.0})
    draw = simulate_shot({**base, "spin_axis_deg": -12.0})

    assert abs(straight.metrics.offline_m) < 0.05
    assert fade.metrics.offline_m > 8.0
    assert draw.metrics.offline_m < -8.0
    assert abs(fade.metrics.offline_m + draw.metrics.offline_m) < 0.2


def test_wind_altitude_and_sign_calibration():
    shot = {
        "speed_mps": 60.0,
        "launch_angle_deg": 13.5,
        "launch_direction_deg": -4.0,
        "total_spin_rpm": 3000.0,
        "spin_axis_deg": 8.0,
    }
    calm = simulate_shot(shot)
    headwind = simulate_shot(shot, Environment(wind_speed_mps=6.0, wind_direction_deg=180.0))
    tailwind = simulate_shot(shot, Environment(wind_speed_mps=6.0, wind_direction_deg=0.0))
    altitude = simulate_shot(shot, Environment(altitude_m=1600.0))
    flipped = simulate_shot(shot, Environment(flip_launch_direction=True, flip_spin_axis=True))

    assert headwind.metrics.carry_m < calm.metrics.carry_m < tailwind.metrics.carry_m
    assert altitude.metrics.carry_m > calm.metrics.carry_m
    assert abs(flipped.metrics.offline_m + calm.metrics.offline_m) < 0.2


def test_club_and_swing_derived_metrics():
    event = {
        "shot": {
            "shot_id": 213581,
            "ball": {
                "launch_angle_deg": 33.8,
                "launch_direction_deg": -6.1,
                "speed_mps": 27.25,
                "spin_axis_deg": 0.7,
                "total_spin_rpm": 6325.0,
            },
            "club": {
                "speed_mps": 27.93,
                "face_deg": -6.6,
                "path_deg": -5.2,
                "attack_deg": -3.3,
            },
            "swing": {
                "backswing_start_ms": 212558,
                "downswing_start_ms": 213379,
                "impact_ms": 213581,
            },
        }
    }
    res = simulate_shot(event)
    m = res.metrics
    assert m.smash_factor is not None and 0.95 < m.smash_factor < 1.0
    assert m.face_to_path_deg is not None and abs(m.face_to_path_deg - (-1.4)) < 1e-6
    assert m.backswing_ms == 821
    assert m.downswing_ms == 202
    assert m.swing_tempo is not None and 4.0 < m.swing_tempo < 4.1


def test_zero_speed_shot_is_safe():
    res = simulate_shot({"ball": {"speed_mps": 0.0}})
    assert res.metrics.carry_m == 0.0
    assert len(res.points) == 1


def test_loader_and_deduplication(tmp_path: Path):
    synthetic = REPO_ROOT / "examples" / "synthetic.jsonl"
    loaded = load_shots_from_file(synthetic)
    assert len(loaded) == 1
    assert loaded[0]["shot"]["shot_id"] == 7

    # Duplicate .jsonl + .shot.json with matching stem & shot_id deduplicates cleanly
    shot_json = tmp_path / "synthetic.shot.json"
    shot_json.write_text(json.dumps({"shot": loaded[0]["shot"]}), encoding="utf-8")
    copied_jsonl = tmp_path / "synthetic.jsonl"
    copied_jsonl.write_text(synthetic.read_text(encoding="utf-8"), encoding="utf-8")

    deduped = load_shots_from_paths([tmp_path])
    assert len(deduped) == 1

    uploaded = parse_uploaded_text("test.shot.json", shot_json.read_text(encoding="utf-8"))
    assert len(uploaded) == 1
    assert uploaded[0]["source_kind"] == "upload"


def test_tracer_app_routes():
    synthetic = REPO_ROOT / "examples" / "synthetic.jsonl"
    shots = load_shots_from_file(synthetic)
    app = TracerApp(shots)

    status, ctype, html = app.handle_get("/")
    assert status == 200
    assert "text/html" in ctype
    assert b"R10 SHOT TRACER" in html

    status, _, js_bytes = app.handle_get("/app.js")
    assert status == 200
    assert b"loadInitialShots" in js_bytes

    status, _, raw_shots = app.handle_get("/api/shots")
    assert status == 200
    data = json.loads(raw_shots.decode("utf-8"))
    assert len(data["shots"]) == 1
    assert len(data["presets"]) >= 3

    status, sim = app.handle_post(
        "/api/simulate",
        {
            "shot": shots[0]["shot"],
            "environment": {"wind_speed_mps": 4.0, "wind_direction_deg": 180.0},
        },
    )
    assert status == 200
    assert sim["flight"]["metrics"]["carry_m"] > 100.0
    assert len(sim["flight"]["points"]) > 10

    status, parsed = app.handle_post(
        "/api/parse",
        {
            "filename": "synthetic.jsonl",
            "content": synthetic.read_text(encoding="utf-8"),
        },
    )
    assert status == 200
    assert len(parsed["shots"]) == 1
    assert parsed["shots"][0]["flight"]["metrics"]["carry_yd"] > 190.0

    # Path traversal blocked
    status, _, _ = app.handle_get("/../cli.py")
    assert status == 404


def test_cli_trace_summary_and_json(capsys):
    synthetic = str(REPO_ROOT / "examples" / "synthetic.jsonl")
    assert cli_main(["trace", synthetic, "--summary"]) == 0
    out = capsys.readouterr().out
    assert "Example #7" in out
    assert "yd" in out

    assert cli_main(["trace", synthetic, "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert len(payload) == 1
    assert payload[0]["flight"]["metrics"]["carry_yd"] > 190.0


def test_live_broker_broadcast_and_dedup():
    broker = LiveBroker(mode="live", detail="Connecting...")
    app = TracerApp([], broker=broker)
    sub = broker.subscribe()

    broker.handle_r10_event({"state": "waiting"}, source="live.jsonl", app=app)
    ev_name, payload = sub.get_nowait()
    assert ev_name == "status"
    assert payload["state"] == "waiting"

    shot_event = {
        "t_ms": 1234.0,
        "state": "processing",
        "shot": {
            "shot_id": 42,
            "ball": {
                "speed_mps": 55.0,
                "launch_angle_deg": 15.0,
                "launch_direction_deg": 1.0,
                "total_spin_rpm": 5200.0,
                "spin_axis_deg": -3.0,
            },
        },
    }
    traced = broker.handle_r10_event(shot_event, source="live.jsonl", app=app)
    assert traced is not None
    assert traced["source_kind"] == "live"
    assert len(app.initial_traced) == 1

    # Retransmission of same shot_id from same source is deduplicated
    dup = broker.handle_r10_event(shot_event, source="live.jsonl", app=app)
    assert dup is None
    assert len(app.initial_traced) == 1

    events = []
    while not sub.empty():
        events.append(sub.get_nowait())
    assert any(name == "shot" and body["shot"]["shot_id"] == 42 for name, body in events)
    broker.unsubscribe(sub)


def test_capture_watcher_streams_appended_shots(tmp_path: Path):
    synthetic_lines = (REPO_ROOT / "examples" / "synthetic.jsonl").read_text(encoding="utf-8")
    live_file = tmp_path / "session.jsonl"
    live_file.write_text("", encoding="utf-8")

    broker = LiveBroker(mode="watch", detail="Watching")
    app = TracerApp([], broker=broker)
    sub = broker.subscribe()
    watcher = CaptureWatcher(live_file, broker, app)

    # Initial poll seeks to end (empty file)
    assert watcher.poll_once(initial_seek_to_end=True) == 0

    # Append synthetic capture lines as if r10 capture is writing live
    with live_file.open("a", encoding="utf-8") as fh:
        fh.write(synthetic_lines)

    emitted = watcher.poll_once(initial_seek_to_end=False)
    assert emitted == 1
    assert len(app.initial_traced) == 1
    assert app.initial_traced[0]["shot"]["shot_id"] == 7

    # Subsequent poll with no new data emits nothing
    assert watcher.poll_once(initial_seek_to_end=False) == 0
    broker.unsubscribe(sub)


def test_shot_session_auto_wakes_from_standby():
    from r10 import protocol as p
    from r10.session import ShotSession

    session = ShotSession()
    session.session = 1
    session.counter = len(session.requests)  # startup already complete

    standby_payload = p.request(83, b"")
    chunks = list(session.advance(bytes([1]), {"state": "standby"}, standby_payload))
    # Should yield ACK + wake request chunks and increment counter
    assert len(chunks) >= 2
    assert session.counter == len(session.requests) + 1


def test_shot_retention_caps_at_25_in_memory_and_on_disk(tmp_path: Path):
    recent_file = tmp_path / "captures" / RECENT_SHOTS_FILENAME
    broker = LiveBroker(mode="live")
    app = TracerApp([], broker=broker, recent_shots_path=recent_file)
    assert app.max_shots == MAX_RETAINED_SHOTS == 25

    for i in range(32):
        broker.handle_r10_event(
            {
                "t_ms": float(i * 100),
                "shot": {
                    "shot_id": 1000 + i,
                    "ball": {
                        "speed_mps": 30.0 + (i % 5),
                        "launch_angle_deg": 28.0,
                        "launch_direction_deg": 0.0,
                        "total_spin_rpm": 5500.0,
                        "spin_axis_deg": 0.0,
                    },
                },
            },
            source="live",
            app=app,
        )

    assert len(app.initial_traced) == 25
    # Newest shot (#1031) is first; oldest retained is #1007
    assert app.initial_traced[0]["shot"]["shot_id"] == 1031
    assert app.initial_traced[-1]["shot"]["shot_id"] == 1007

    # Health reports monotonic shot_seq & latest_shot_id even at cap
    st, _, raw = app.handle_get("/api/health")
    assert st == 200
    health = json.loads(raw.decode("utf-8"))
    assert health["shot_count"] == 25
    assert health["shot_seq"] == 32
    assert health["latest_shot_id"] == app.initial_traced[0]["id"]

    # Disk persistence strictly contains the last 25 shots
    saved = json.loads(recent_file.read_text(encoding="utf-8"))
    assert len(saved) == 25
    assert saved[0]["shot"]["shot_id"] == 1031
    assert saved[-1]["shot"]["shot_id"] == 1007


def test_compact_captures_prunes_old_files_and_preserves_device(tmp_path: Path):
    cap_dir = tmp_path / "captures"
    cap_dir.mkdir()
    device_cache = tmp_path / "known_devices.json"

    # Old .jsonl with device header (0 shots) + 30 .shot.json shots across two files
    (cap_dir / "20261210T000000Z.jsonl").write_text(
        json.dumps({"kind": "start", "address": "R10-SAVED-UUID", "name": "Approach R10"}) + "\n",
        encoding="utf-8",
    )
    batch1 = [
        {
            "shot": {
                "shot_id": i,
                "ball": {
                    "speed_mps": 28.0,
                    "launch_angle_deg": 30.0,
                    "total_spin_rpm": 6000.0,
                },
            }
        }
        for i in range(1, 16)
    ]
    batch2 = [
        {
            "shot": {
                "shot_id": i,
                "ball": {
                    "speed_mps": 32.0,
                    "launch_angle_deg": 28.0,
                    "total_spin_rpm": 5800.0,
                },
            }
        }
        for i in range(16, 31)
    ]
    (cap_dir / "20261211T000000Z.shot.json").write_text(json.dumps(batch1), encoding="utf-8")
    (cap_dir / "20261212T000000Z.shot.json").write_text(json.dumps(batch2), encoding="utf-8")

    kept = compact_captures(cap_dir, max_shots=25, device_cache_path=device_cache)
    assert len(kept) == 25
    assert kept[0]["shot"]["shot_id"] == 30
    assert kept[-1]["shot"]["shot_id"] == 6

    # Only recent_shots.json remains in captures/
    remaining = [p.name for p in cap_dir.iterdir()]
    assert remaining == [RECENT_SHOTS_FILENAME]

    # R10 device address was preserved in cache
    devices = discover_known_devices(tmp_path, cache_path=device_cache)
    assert any(d["address"] == "R10-SAVED-UUID" for d in devices)
