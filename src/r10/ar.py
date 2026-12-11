"""Monocular AR camera calibration, CV golf ball detection, and HTTPS helpers."""

from __future__ import annotations

import math
import socket
import subprocess
from collections import deque
from dataclasses import dataclass
from pathlib import Path

from .flight import BALL_RADIUS_M


@dataclass(frozen=True)
class BallDetection:
    """Detected golf ball position and radius in image pixel coordinates."""

    u_px: float
    v_px: float
    radius_px: float
    confidence: float
    area_px: int = 0
    green_support: float = 0.0


@dataclass(frozen=True)
class ARCameraCalibration:
    """Pinhole camera anchored pixel-exactly onto a CV-detected golf ball.

    World coordinate system matches flight.py:
      x = lateral (+right), y = height (+up), z = downrange (+forward).
    The detected golf ball defines the world origin (0, 0, 0).
    """

    width_px: int
    height_px: int
    ball_u_px: float
    ball_v_px: float
    ball_radius_px: float = 8.0
    fov_y_deg: float = 54.0
    yaw_deg: float = 0.0  # +camera pans right relative to target line
    pitch_deg: float = 8.0  # +camera tilts downward toward ground
    roll_deg: float = 0.0
    camera_height_m: float = 1.25
    depth_mode: str = "height"  # "height" | "ball_size" | "manual"
    manual_depth_m: float = 3.0

    @property
    def focal_px(self) -> float:
        fov_rad = math.radians(max(20.0, min(110.0, self.fov_y_deg)))
        return (self.height_px * 0.5) / math.tan(fov_rad * 0.5)

    def world_to_camera_dir(self, x: float, y: float, z: float) -> tuple[float, float, float]:
        """Apply R (yaw -> pitch -> roll) to a world-space vector."""
        yaw = math.radians(self.yaw_deg)
        pitch = math.radians(self.pitch_deg)
        roll = math.radians(self.roll_deg)

        cy, sy = math.cos(yaw), math.sin(yaw)
        x1 = x * cy - z * sy
        y1 = y
        z1 = x * sy + z * cy

        cp, sp = math.cos(pitch), math.sin(pitch)
        x2 = x1
        y2 = y1 * cp + z1 * sp
        z2 = -y1 * sp + z1 * cp

        cr, sr = math.cos(roll), math.sin(roll)
        x3 = x2 * cr - y2 * sr
        y3 = x2 * sr + y2 * cr
        return x3, y3, z2

    def camera_to_world_dir(self, cx: float, cy: float, cz: float) -> tuple[float, float, float]:
        """Apply R^T (inverse rotation) to a camera-space vector."""
        yaw = math.radians(self.yaw_deg)
        pitch = math.radians(self.pitch_deg)
        roll = math.radians(self.roll_deg)

        cr, sr = math.cos(roll), math.sin(roll)
        x2 = cx * cr + cy * sr
        y2 = -cx * sr + cy * cr
        z2 = cz

        cp, sp = math.cos(pitch), math.sin(pitch)
        x1 = x2
        y1 = y2 * cp - z2 * sp
        z1 = y2 * sp + z2 * cp

        cyw, syw = math.cos(yaw), math.sin(yaw)
        x = x1 * cyw + z1 * syw
        y = y1
        z = -x1 * syw + z1 * cyw
        return x, y, z

    def ball_ray_cam(self) -> tuple[float, float, float]:
        """Unnormalized camera-space ray (xn, yn, 1) through the detected golf ball pixel."""
        f = self.focal_px
        xn = (self.ball_u_px - self.width_px * 0.5) / f
        yn = -(self.ball_v_px - self.height_px * 0.5) / f
        return xn, yn, 1.0

    def estimate_ball_depth_m(self) -> float:
        """Estimate camera-space z-depth (m) to the golf ball."""
        if self.depth_mode == "manual":
            return max(0.6, min(15.0, self.manual_depth_m))

        if self.depth_mode == "ball_size" and self.ball_radius_px >= 1.5:
            depth = (self.focal_px * BALL_RADIUS_M) / self.ball_radius_px
            return max(0.8, min(12.0, depth))

        # Default "height" mode: intersect ball ray with ground plane y = 0 from camera_height_m
        rx, ry, rz = self.ball_ray_cam()
        _, wy, _ = self.camera_to_world_dir(rx, ry, rz)
        if wy < -0.04:
            depth = self.camera_height_m / (-wy)
            return max(0.8, min(12.0, depth))
        return max(0.8, min(12.0, self.manual_depth_m))

    def ball_position_cam(self) -> tuple[float, float, float]:
        """3D coordinates of the golf ball in camera space."""
        d = self.estimate_ball_depth_m()
        xn, yn, _ = self.ball_ray_cam()
        return xn * d, yn * d, d

    def camera_position_world(self) -> tuple[float, float, float]:
        """World-space camera position implied by the pixel-exact ball anchor."""
        bx, by, bz = self.ball_position_cam()
        wx, wy, wz = self.camera_to_world_dir(bx, by, bz)
        return -wx, -wy, -wz

    def project_world_to_pixel(
        self, x_m: float, y_m: float, z_m: float
    ) -> tuple[float, float, float] | None:
        """Project a world 3D point to (u_px, v_px, cam_depth_m).

        Guarantees (0, 0, 0) projects exactly to (ball_u_px, ball_v_px).
        """
        bx, by, bz = self.ball_position_cam()
        rx, ry, rz = self.world_to_camera_dir(x_m, y_m, z_m)
        cx = rx + bx
        cy = ry + by
        cz = rz + bz
        if cz <= 0.15:
            return None
        f = self.focal_px
        u = self.width_px * 0.5 + (cx / cz) * f
        v = self.height_px * 0.5 - (cy / cz) * f
        return u, v, cz


def is_green_turf_rgb(r: int, g: int, b: int, *, strictness: float = 0.5) -> bool:
    """Return True if an RGB pixel matches golf turf, grass, or a green hitting mat.

    strictness in [0.0, 1.0]: 0.0 is permissive for dim indoor mats, 1.0 requires vivid green.
    """
    if g < 22:
        return False
    cmax = r if (r >= g and r >= b) else (g if g >= b else b)
    cmin = r if (r <= g and r <= b) else (g if g <= b else b)
    if cmax <= 0:
        return False

    sat = (cmax - cmin) / cmax
    min_sat = 0.10 + 0.14 * max(0.0, min(1.0, strictness))
    if sat < min_sat:
        return False

    total = r + g + b
    exg_ratio = (2 * g - r - b) / total
    min_exg = 0.04 + 0.07 * max(0.0, min(1.0, strictness))

    # True green / emerald / cool-LED turf
    if g > r + 4 and g >= b + 3 and exg_ratio >= min_exg:
        return True

    # Warm sunlit yellow-green grass (rejects bright yellow golf balls where r > g + 8)
    if g >= r - 6 and (g - b) >= 22 and (r - b) >= 14 and exg_ratio >= min_exg * 0.75:
        return True

    return False


def detect_golf_ball_rgb(
    rgb: bytes | bytearray,
    width: int,
    height: int,
    *,
    ball_color: str = "white",
    min_luma: float = 175.0,
    max_saturation: float = 0.28,
    min_radius_px: float = 3.0,
    max_radius_px: float = 40.0,
    require_green: bool = True,
    min_green_fraction: float = 0.35,
    green_strictness: float = 0.5,
    roi: tuple[int, int, int, int] | None = None,
) -> BallDetection | None:
    """Detect the highest-confidence golf ball in a tightly-packed RGB24 image buffer.

    Uses luminance + saturation thresholding, 4-connected component extraction,
    circularity/aspect/radial-roundness filtering, radial ring luma contrast,
    and green turf/hitting-mat surround + beneath-tee gating.
    Mirrors the real-time browser CV detector in src/r10/web/cv.js.
    """
    if width <= 0 or height <= 0 or len(rgb) < width * height * 3:
        return None

    if roi is None:
        x0, y0, x1, y1 = 0, int(height * 0.15), width, height
    else:
        x0 = max(0, min(width, roi[0]))
        y0 = max(0, min(height, roi[1]))
        x1 = max(x0, min(width, roi[2]))
        y1 = max(y0, min(height, roi[3]))

    rw = x1 - x0
    rh = y1 - y0
    if rw < 6 or rh < 6:
        return None

    luma_grid = bytearray(width * height)
    green_grid = bytearray(width * height)
    mask = bytearray(rw * rh)

    for y in range(height):
        row_off = y * width
        for x in range(width):
            idx = (row_off + x) * 3
            r = rgb[idx]
            g = rgb[idx + 1]
            b = rgb[idx + 2]
            luma = int(0.299 * r + 0.587 * g + 0.114 * b)
            p_idx = row_off + x
            luma_grid[p_idx] = luma
            if is_green_turf_rgb(r, g, b, strictness=green_strictness):
                green_grid[p_idx] = 1

            if x0 <= x < x1 and y0 <= y < y1 and luma >= min_luma:
                cmax = max(r, g, b)
                cmin = min(r, g, b)
                sat = (cmax - cmin) / cmax if cmax > 0 else 0.0
                if ball_color == "yellow":
                    is_ball = (
                        r >= min_luma and g >= min_luma * 0.85 and (r - b) >= 45 and (g - b) >= 40
                    )
                else:
                    is_ball = sat <= max_saturation
                if is_ball:
                    mask[(y - y0) * rw + (x - x0)] = 1

    min_area = max(14, int(math.pi * min_radius_px * min_radius_px * 0.7))
    max_area = int(math.pi * max_radius_px * max_radius_px * 1.35)

    visited = bytearray(rw * rh)
    best: BallDetection | None = None

    for ly in range(rh):
        for lx in range(rw):
            pos = ly * rw + lx
            if not mask[pos] or visited[pos]:
                continue

            queue: deque[tuple[int, int]] = deque([(lx, ly)])
            visited[pos] = 1
            area = 0
            sum_x = 0
            sum_y = 0
            sum_luma = 0
            bx0 = bx1 = lx
            by0 = by1 = ly
            boundary: list[tuple[int, int]] = []

            while queue:
                cx, cy = queue.popleft()
                gx = x0 + cx
                gy = y0 + cy
                area += 1
                sum_x += gx
                sum_y += gy
                sum_luma += luma_grid[gy * width + gx]
                if cx < bx0:
                    bx0 = cx
                if cx > bx1:
                    bx1 = cx
                if cy < by0:
                    by0 = cy
                if cy > by1:
                    by1 = cy

                is_edge = False
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < rw and 0 <= ny < rh:
                        npos = ny * rw + nx
                        if mask[npos]:
                            if not visited[npos]:
                                visited[npos] = 1
                                queue.append((nx, ny))
                        else:
                            is_edge = True
                    else:
                        is_edge = True
                if is_edge:
                    boundary.append((gx, gy))

            if area < min_area or area > max_area:
                continue

            bw = bx1 - bx0 + 1
            bh = by1 - by0 + 1
            aspect = min(bw, bh) / max(bw, bh)
            if aspect < 0.68:
                continue

            fill = area / (math.pi * (bw * 0.5) * (bh * 0.5))
            if fill < 0.62 or fill > 1.20:
                continue

            u = sum_x / area
            v = sum_y / area
            radius = math.sqrt(area / math.pi)
            mean_ball_luma = sum_luma / area

            # Radial roundness check: reject jagged specular glare / irregular shapes
            if len(boundary) >= 8:
                dists = [math.hypot(px - u, py - v) for px, py in boundary]
                mean_d = sum(dists) / len(dists)
                if mean_d > 0.5:
                    var_d = sum((d - mean_d) ** 2 for d in dists) / len(dists)
                    radial_cv = math.sqrt(var_d) / mean_d
                    if radial_cv > 0.24:
                        continue
                    roundness = max(0.0, 1.0 - radial_cv * 3.0)
                else:
                    roundness = 0.5
            else:
                roundness = 0.5

            # Sample 16-point surround ring at 1.55r and 2.15r for contrast + green turf
            ring_luma_sum = 0.0
            ring_cnt = 0
            ring_green = 0
            for mult in (1.55, 2.15):
                ring_r = max(radius * mult, radius + 3.0)
                for k in range(16):
                    ang = (2.0 * math.pi * k) / 16.0
                    sx = int(round(u + math.cos(ang) * ring_r))
                    sy = int(round(v + math.sin(ang) * ring_r))
                    if 0 <= sx < width and 0 <= sy < height:
                        s_idx = sy * width + sx
                        ring_luma_sum += luma_grid[s_idx]
                        ring_green += green_grid[s_idx]
                        ring_cnt += 1

            if ring_cnt < 10:
                continue
            contrast = (mean_ball_luma - (ring_luma_sum / ring_cnt)) / 255.0
            if contrast < 0.14:
                continue

            # Sample downward turf fan beneath ball (supports balls elevated on tees)
            below_green = 0
            below_cnt = 0
            for mult in (1.4, 2.2, 3.2):
                br = max(radius * mult, radius + 3.0)
                for deg in (35, 55, 75, 90, 105, 125, 145):
                    rad = math.radians(deg)
                    sx = int(round(u + math.cos(rad) * br))
                    sy = int(round(v + math.sin(rad) * br))
                    if 0 <= sx < width and 0 <= sy < height:
                        below_green += green_grid[sy * width + sx]
                        below_cnt += 1

            ring_green_frac = ring_green / ring_cnt
            below_green_frac = (below_green / below_cnt) if below_cnt >= 6 else ring_green_frac
            green_support = max(ring_green_frac, below_green_frac * 0.95)

            if require_green and green_support < min_green_fraction:
                continue

            circularity_score = max(0.0, 1.0 - abs(1.0 - fill) * 1.8)
            base_score = (
                0.24 * aspect
                + 0.22 * circularity_score
                + 0.18 * roundness
                + 0.26 * min(1.0, contrast * 2.2)
            )
            green_bonus = (0.30 if require_green else 0.18) * min(1.0, green_support * 1.25)
            confidence = min(1.0, base_score + green_bonus)
            if best is None or confidence > best.confidence:
                best = BallDetection(
                    u_px=u,
                    v_px=v,
                    radius_px=radius,
                    confidence=round(confidence, 4),
                    area_px=area,
                    green_support=round(green_support, 4),
                )

    return best


def get_lan_ip() -> str | None:
    """Best-effort local LAN IPv4 address for opening the AR tracer on a phone."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.0.2.1", 80))
        ip = sock.getsockname()[0]
        return ip if ip and not ip.startswith("127.") else None
    except OSError:
        return None
    finally:
        sock.close()


def ensure_self_signed_cert(
    cert_dir: Path,
    *,
    lan_ip: str | None = None,
) -> tuple[Path, Path]:
    """Ensure a local self-signed TLS cert/key exists for phone HTTPS camera access."""
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / "r10-tracer-cert.pem"
    key_path = cert_dir / "r10-tracer-key.pem"
    ip_marker = cert_dir / "r10-tracer-ip.txt"

    target_ip = lan_ip or get_lan_ip() or "127.0.0.1"
    if (
        cert_path.is_file()
        and key_path.is_file()
        and ip_marker.is_file()
        and ip_marker.read_text(encoding="utf-8").strip() == target_ip
    ):
        return cert_path, key_path

    san = f"DNS:localhost,IP:127.0.0.1,IP:{target_ip}"
    cmd = [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        str(key_path),
        "-out",
        str(cert_path),
        "-days",
        "30",
        "-subj",
        "/CN=R10 Shot Tracer Local",
        "-addext",
        f"subjectAltName={san}",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"openssl failed to generate self-signed cert: {proc.stderr.strip()}")
    ip_marker.write_text(target_ip, encoding="utf-8")
    return cert_path, key_path
