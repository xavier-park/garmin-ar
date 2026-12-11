import math
from pathlib import Path

from r10.ar import (
    ARCameraCalibration,
    detect_golf_ball_rgb,
    ensure_self_signed_cert,
    is_green_turf_rgb,
)
from r10.tracer import BleController, LiveBroker, TracerApp, discover_known_devices


def _make_synthetic_range_frame(
    width: int,
    height: int,
    ball: tuple[float, float, float] | None = None,
    ball_rgb: tuple[int, int, int] = (245, 246, 244),
    add_white_line: bool = True,
) -> bytearray:
    buf = bytearray(width * height * 3)
    horizon_y = int(height * 0.22)
    for y in range(height):
        for x in range(width):
            idx = (y * width + x) * 3
            if y < horizon_y:
                # Bright overcast sky (distractor)
                buf[idx : idx + 3] = bytes((225, 232, 240))
            else:
                # Driving range turf / mat
                buf[idx : idx + 3] = bytes((38, 92, 52))

    # Elongated bright white range divider / mat edge line (should be rejected by aspect ratio)
    if add_white_line:
        for y in range(int(height * 0.65), int(height * 0.68)):
            for x in range(20, width - 20):
                idx = (y * width + x) * 3
                buf[idx : idx + 3] = bytes((240, 240, 240))

    if ball is not None:
        bx, by, br = ball
        r2 = br * br
        for y in range(max(0, int(by - br - 2)), min(height, int(by + br + 3))):
            for x in range(max(0, int(bx - br - 2)), min(width, int(bx + br + 3))):
                if (x - bx) ** 2 + (y - by) ** 2 <= r2:
                    idx = (y * width + x) * 3
                    buf[idx : idx + 3] = bytes(ball_rgb)

    return buf


def test_ar_calibration_anchors_ball_pixel_exactly():
    for mode in ("height", "ball_size", "manual"):
        for yaw, pitch, roll in [(0.0, 8.0, 0.0), (14.5, 16.0, -4.5), (-22.0, 5.0, 3.0)]:
            cal = ARCameraCalibration(
                width_px=1280,
                height_px=720,
                ball_u_px=612.5,
                ball_v_px=548.0,
                ball_radius_px=7.2,
                fov_y_deg=56.0,
                yaw_deg=yaw,
                pitch_deg=pitch,
                roll_deg=roll,
                camera_height_m=1.35,
                depth_mode=mode,
                manual_depth_m=3.2,
            )
            proj = cal.project_world_to_pixel(0.0, 0.0, 0.0)
            assert proj is not None
            u, v, depth = proj
            assert abs(u - cal.ball_u_px) < 1e-6
            assert abs(v - cal.ball_v_px) < 1e-6
            assert depth > 0.5


def test_ar_calibration_rotation_and_directions():
    cal = ARCameraCalibration(
        width_px=1280,
        height_px=720,
        ball_u_px=640.0,
        ball_v_px=560.0,
        fov_y_deg=54.0,
        yaw_deg=0.0,
        pitch_deg=10.0,
        roll_deg=0.0,
        camera_height_m=1.4,
        depth_mode="height",
    )
    # Round-trip rotation is identity
    cx, cy, cz = cal.world_to_camera_dir(1.2, -0.7, 3.4)
    wx, wy, wz = cal.camera_to_world_dir(cx, cy, cz)
    assert math.isclose(wx, 1.2, abs_tol=1e-6)
    assert math.isclose(wy, -0.7, abs_tol=1e-6)
    assert math.isclose(wz, 3.4, abs_tol=1e-6)

    # Height mode places implied world camera height exactly at camera_height_m
    _, cam_y, _ = cal.camera_position_world()
    assert math.isclose(cam_y, 1.4, abs_tol=1e-5)

    # Downrange + up projects above the tee; +right projects right of the tee
    up_pt = cal.project_world_to_pixel(0.0, 12.0, 40.0)
    right_pt = cal.project_world_to_pixel(8.0, 5.0, 40.0)
    assert up_pt is not None and up_pt[1] < cal.ball_v_px
    assert right_pt is not None and right_pt[0] > cal.ball_u_px


def test_cv_detects_white_golf_ball_and_ignores_distractors():
    frame = _make_synthetic_range_frame(320, 180, ball=(162.0, 138.0, 7.0), add_white_line=True)
    det = detect_golf_ball_rgb(frame, 320, 180, ball_color="white")
    assert det is not None
    assert abs(det.u_px - 162.0) < 0.8
    assert abs(det.v_px - 138.0) < 0.8
    assert abs(det.radius_px - 7.0) < 1.0
    assert det.confidence >= 0.7
    assert det.green_support >= 0.8


def test_green_turf_classifier_distinguishes_turf_from_room_clutter():
    # Indoor dark mat, emerald mat, outdoor sunlit grass, cool LED turf
    assert is_green_turf_rgb(26, 58, 32)
    assert is_green_turf_rgb(45, 118, 56)
    assert is_green_turf_rgb(105, 142, 55)
    assert is_green_turf_rgb(30, 88, 72)

    # Reject neutral gray, black rubber, white wall, beige wood, blue wall, yellow ball
    assert not is_green_turf_rgb(40, 44, 41)
    assert not is_green_turf_rgb(220, 224, 218)
    assert not is_green_turf_rgb(155, 128, 95)
    assert not is_green_turf_rgb(55, 90, 150)
    assert not is_green_turf_rgb(245, 232, 48)


def test_cv_rejects_round_white_noise_off_green_and_picks_ball_on_green_mat():
    w, h = 320, 180
    buf = bytearray(w * h * 3)
    # Dark gray indoor floor everywhere
    for i in range(0, len(buf), 3):
        buf[i : i + 3] = bytes((38, 40, 42))

    # Bright round white light/coaster on gray floor (NO green around it!)
    for y in range(60, 84):
        for x in range(70, 94):
            if (x - 82) ** 2 + (y - 72) ** 2 <= 9**2:
                idx = (y * w + x) * 3
                buf[idx : idx + 3] = bytes((255, 255, 255))

    # With require_green=True and no green mat, the room distractor MUST be rejected
    assert detect_golf_ball_rgb(buf, w, h, require_green=True) is None

    # Now place a green hitting mat patch in the lower right and a real ball on it
    for y in range(110, 175):
        for x in range(170, 290):
            idx = (y * w + x) * 3
            buf[idx : idx + 3] = bytes((34, 82, 44))
    for y in range(132, 152):
        for x in range(215, 235):
            if (x - 225) ** 2 + (y - 142) ** 2 <= 6.5**2:
                idx = (y * w + x) * 3
                buf[idx : idx + 3] = bytes((242, 244, 240))

    det = detect_golf_ball_rgb(buf, w, h, require_green=True)
    assert det is not None
    assert abs(det.u_px - 225.0) < 0.8
    assert abs(det.v_px - 142.0) < 0.8
    assert det.green_support >= 0.8


def test_cv_detects_ball_elevated_on_tee_above_green_mat():
    w, h = 320, 180
    buf = bytearray(w * h * 3)
    # Upper 60% dark simulator net/wall, lower 40% green hitting mat
    mat_top = 108
    for y in range(h):
        for x in range(w):
            idx = (y * w + x) * 3
            buf[idx : idx + 3] = bytes((30, 32, 36) if y < mat_top else (38, 92, 48))

    # Ball perched on a tee right above the mat edge (y=102, r=6 -> upper ring is dark wall,
    # lower fan beneath is green mat!)
    for y in range(94, 110):
        for x in range(152, 168):
            if (x - 160) ** 2 + (y - 102) ** 2 <= 6**2:
                idx = (y * w + x) * 3
                buf[idx : idx + 3] = bytes((245, 245, 243))

    det = detect_golf_ball_rgb(buf, w, h, require_green=True)
    assert det is not None
    assert abs(det.u_px - 160.0) < 0.8
    assert abs(det.v_px - 102.0) < 0.8
    assert det.green_support >= 0.65


def test_cv_detects_yellow_ball_and_handles_empty_turf():
    yellow_frame = _make_synthetic_range_frame(
        320, 180, ball=(110.0, 145.0, 6.5), ball_rgb=(242, 232, 48), add_white_line=True
    )
    det = detect_golf_ball_rgb(yellow_frame, 320, 180, ball_color="yellow")
    assert det is not None
    assert abs(det.u_px - 110.0) < 0.8
    assert abs(det.v_px - 145.0) < 0.8

    empty = _make_synthetic_range_frame(320, 180, ball=None, add_white_line=True)
    assert detect_golf_ball_rgb(empty, 320, 180, ball_color="white") is None


def test_self_signed_cert_generation_and_cv_js_route(tmp_path: Path):
    cert, key = ensure_self_signed_cert(tmp_path, lan_ip="127.0.0.1")
    assert cert.is_file() and key.is_file()
    assert b"BEGIN CERTIFICATE" in cert.read_bytes()

    # Second call reuses cached cert
    mtime = cert.stat().st_mtime_ns
    cert2, key2 = ensure_self_signed_cert(tmp_path, lan_ip="127.0.0.1")
    assert cert2 == cert and key2 == key
    assert cert2.stat().st_mtime_ns == mtime

    app = TracerApp([])
    status, ctype, data = app.handle_get("/cv.js")
    assert status == 200
    assert "javascript" in ctype
    assert b"GolfBallTracker" in data


def test_ble_controller_known_devices_and_api(tmp_path: Path):
    import json

    cap_dir = tmp_path / "captures"
    cap_dir.mkdir()
    (cap_dir / "20261211T000000Z.jsonl").write_text(
        json.dumps({"kind": "start", "address": "TEST-UUID-1234", "name": "Approach R10"}) + "\n",
        encoding="utf-8",
    )

    known = discover_known_devices(tmp_path)
    assert len(known) == 1
    assert known[0]["address"] == "TEST-UUID-1234"

    broker = LiveBroker()
    ctrl = BleController(broker, base_dir=tmp_path)
    app = TracerApp([], broker=broker, ble_controller=ctrl)

    status, _, raw = app.handle_get("/api/ble/state")
    assert status == 200
    state = json.loads(raw.decode("utf-8"))
    assert state["active"] is False
    assert state["devices"][0]["address"] == "TEST-UUID-1234"

    status, resp = app.handle_post("/api/ble/disconnect", {})
    assert status == 200
    assert resp["ok"] is True
