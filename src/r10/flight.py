"""3D aerodynamic golf ball flight simulation from Garmin Approach R10 shot data."""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass

# Standard USGA / R&A golf ball physical constants
BALL_MASS_KG = 0.045926
BALL_RADIUS_M = 0.021335
BALL_AREA_M2 = math.pi * BALL_RADIUS_M**2
GRAVITY_MPS2 = 9.80665
SPIN_DECAY_TAU_S = 25.0

YARDS_PER_METER = 1.0936132983377078
FEET_PER_METER = 3.280839895013123
MPH_PER_MPS = 2.2369362920544025


@dataclass(frozen=True)
class Environment:
    """Atmospheric and sign-calibration settings for flight simulation."""

    altitude_m: float = 0.0
    temperature_c: float = 20.0
    wind_speed_mps: float = 0.0
    # Wind direction in degrees: 0 = blowing straight downrange (tailwind),
    # 180 = headwind, 90 = left-to-right crosswind, -90/270 = right-to-left.
    wind_direction_deg: float = 0.0
    # Sign calibration flags (README notes R10 horizontal/spin signs are provisional)
    flip_launch_direction: bool = False
    flip_spin_axis: bool = False

    @property
    def air_density_kg_m3(self) -> float:
        """Compute air density (kg/m^3) from altitude and temperature using ISA."""
        altitude = max(-500.0, min(5000.0, self.altitude_m))
        temp_k = max(220.0, self.temperature_c + 273.15)
        pressure_pa = 101325.0 * (1.0 - 2.25577e-5 * altitude) ** 5.25588
        return pressure_pa / (287.058 * temp_k)

    @property
    def wind_vector_mps(self) -> tuple[float, float, float]:
        """Wind velocity vector (vx_right, vy_up, vz_forward) in m/s."""
        rad = math.radians(self.wind_direction_deg)
        return (
            self.wind_speed_mps * math.sin(rad),
            0.0,
            self.wind_speed_mps * math.cos(rad),
        )


@dataclass(frozen=True)
class TrajectoryPoint:
    """Single 3D sample along the simulated ball flight."""

    t_s: float
    x_m: float  # Lateral (+right, -left)
    y_m: float  # Height (+up)
    z_m: float  # Downrange (+forward)
    vx_mps: float
    vy_mps: float
    vz_mps: float
    speed_mps: float

    def to_dict(self) -> dict[str, float]:
        return {
            "t_s": round(self.t_s, 4),
            "x_m": round(self.x_m, 3),
            "y_m": round(self.y_m, 3),
            "z_m": round(self.z_m, 3),
            "speed_mps": round(self.speed_mps, 3),
        }


@dataclass(frozen=True)
class FlightMetrics:
    """Derived carry, apex, landing, spin, club, and swing metrics."""

    carry_m: float
    total_m: float
    offline_m: float  # +right, -left at carry landing
    apex_m: float
    apex_t_s: float
    apex_z_m: float
    flight_time_s: float
    landing_angle_deg: float
    landing_speed_mps: float
    max_curve_m: float
    backspin_rpm: float
    sidespin_rpm: float
    smash_factor: float | None = None
    face_to_path_deg: float | None = None
    backswing_ms: int | None = None
    downswing_ms: int | None = None
    swing_tempo: float | None = None

    def to_dict(self) -> dict[str, float | int | None]:
        return {
            "carry_m": round(self.carry_m, 2),
            "carry_yd": round(self.carry_m * YARDS_PER_METER, 1),
            "total_m": round(self.total_m, 2),
            "total_yd": round(self.total_m * YARDS_PER_METER, 1),
            "offline_m": round(self.offline_m, 2),
            "offline_yd": round(self.offline_m * YARDS_PER_METER, 1),
            "apex_m": round(self.apex_m, 2),
            "apex_yd": round(self.apex_m * YARDS_PER_METER, 1),
            "apex_ft": round(self.apex_m * FEET_PER_METER, 1),
            "apex_t_s": round(self.apex_t_s, 3),
            "apex_z_m": round(self.apex_z_m, 2),
            "flight_time_s": round(self.flight_time_s, 2),
            "landing_angle_deg": round(self.landing_angle_deg, 1),
            "landing_speed_mps": round(self.landing_speed_mps, 2),
            "max_curve_m": round(self.max_curve_m, 2),
            "backspin_rpm": round(self.backspin_rpm, 0),
            "sidespin_rpm": round(self.sidespin_rpm, 0),
            "smash_factor": round(self.smash_factor, 2) if self.smash_factor is not None else None,
            "face_to_path_deg": (
                round(self.face_to_path_deg, 2) if self.face_to_path_deg is not None else None
            ),
            "backswing_ms": self.backswing_ms,
            "downswing_ms": self.downswing_ms,
            "swing_tempo": round(self.swing_tempo, 2) if self.swing_tempo is not None else None,
        }


@dataclass(frozen=True)
class FlightResult:
    """Complete simulated trajectory, rollout estimate, and derived metrics."""

    points: list[TrajectoryPoint]
    rollout_points: list[TrajectoryPoint]
    metrics: FlightMetrics
    environment: Environment

    def to_dict(self) -> dict:
        return {
            "metrics": self.metrics.to_dict(),
            "environment": asdict(self.environment),
            "points": [pt.to_dict() for pt in self.points],
            "rollout_points": [pt.to_dict() for pt in self.rollout_points],
        }


def _aero_coefficients(speed_mps: float, spin_ratio: float) -> tuple[float, float]:
    """Return (Cd, Cl) for a dimpled golf ball given airspeed and spin ratio S = r*w/v.

    Calibrated against published wind-tunnel fits (Bearman & Harvey, Quintavalla,
    Nathan) and TrackMan PGA Tour carry/apex benchmarks across wedges, irons,
    and drivers.
    """
    s = max(0.0, min(1.0, spin_ratio))

    # Reynolds-dependent base drag (dimple drag crisis transition around 12-38 m/s)
    if speed_mps >= 38.0:
        cd_base = 0.205
    elif speed_mps <= 12.0:
        cd_base = 0.38
    else:
        frac = (38.0 - speed_mps) / (38.0 - 12.0)
        cd_base = 0.205 + 0.175 * (frac * frac)

    # Spin-induced drag increase (calibrated to TrackMan PGA Tour carry across Driver..PW)
    cd = cd_base + 0.26 * s

    # Saturating Magnus lift coefficient
    cl = 0.32 * (1.0 - math.exp(-6.8 * s))
    return cd, cl


def _acceleration(
    vx: float,
    vy: float,
    vz: float,
    wx: float,
    wy: float,
    wz: float,
    rho: float,
    wind: tuple[float, float, float],
) -> tuple[float, float, float]:
    """Compute 3D acceleration (ax, ay, az) under gravity, drag, and Magnus lift."""
    vrel_x = vx - wind[0]
    vrel_y = vy - wind[1]
    vrel_z = vz - wind[2]
    vrel = math.sqrt(vrel_x * vrel_x + vrel_y * vrel_y + vrel_z * vrel_z)

    if vrel < 1e-6:
        return 0.0, -GRAVITY_MPS2, 0.0

    # Cross product omega x v_rel gives Magnus force direction
    mx = wy * vrel_z - wz * vrel_y
    my = wz * vrel_x - wx * vrel_z
    mz = wx * vrel_y - wy * vrel_x
    m_mag = math.sqrt(mx * mx + my * my + mz * mz)

    omega_perp = m_mag / vrel
    spin_ratio = (BALL_RADIUS_M * omega_perp) / vrel
    cd, cl = _aero_coefficients(vrel, spin_ratio)

    q_over_m = 0.5 * rho * BALL_AREA_M2 / BALL_MASS_KG

    # Drag acceleration opposes relative airspeed
    drag_scale = -q_over_m * cd * vrel
    ax = drag_scale * vrel_x
    ay = drag_scale * vrel_y - GRAVITY_MPS2
    az = drag_scale * vrel_z

    # Magnus acceleration along (omega x v_rel) / |omega x v_rel|
    if m_mag > 1e-9:
        magnus_scale = q_over_m * cl * (vrel * vrel) / m_mag
        ax += magnus_scale * mx
        ay += magnus_scale * my
        az += magnus_scale * mz

    return ax, ay, az


def _estimate_rollout(
    land_pt: TrajectoryPoint,
    landing_angle_deg: float,
    backspin_rpm: float,
) -> tuple[list[TrajectoryPoint], float]:
    """Estimate simple fairway rollout beyond carry landing.

    Returns (rollout_points, rollout_distance_m). High-spin steep wedge shots
    stop quickly; shallow low-spin drives roll further.
    """
    horiz_speed = math.hypot(land_pt.vx_mps, land_pt.vz_mps)
    if horiz_speed < 1.0:
        return [], 0.0

    # Empirical fairway bounce/roll model based on landing angle & spin
    angle_factor = max(0.0, 1.0 - (landing_angle_deg - 28.0) / 30.0)
    spin_factor = max(0.12, 1.0 - (backspin_rpm / 9500.0))
    roll_dist = max(0.0, horiz_speed * 1.15 * angle_factor * spin_factor)

    # Cap unrealistic rollout
    roll_dist = min(roll_dist, 45.0)
    if roll_dist < 0.4:
        return [], 0.0

    dir_x = land_pt.vx_mps / horiz_speed
    dir_z = land_pt.vz_mps / horiz_speed
    roll_time = max(0.6, min(3.2, roll_dist / max(4.0, horiz_speed * 0.45)))

    steps = 12
    points: list[TrajectoryPoint] = []
    for i in range(1, steps + 1):
        u = i / steps
        # Ease-out deceleration curve: s(u) = 1 - (1 - u)^2
        s = 1.0 - (1.0 - u) * (1.0 - u)
        dist = roll_dist * s
        # Subtle first bounce arc in the first 35% of rollout
        bounce_h = 0.0
        if u < 0.35:
            b_u = u / 0.35
            bounce_h = min(1.8, roll_dist * 0.07) * math.sin(math.pi * b_u)
        speed = horiz_speed * 0.45 * (1.0 - u)
        points.append(
            TrajectoryPoint(
                t_s=land_pt.t_s + roll_time * u,
                x_m=land_pt.x_m + dir_x * dist,
                y_m=max(0.0, bounce_h),
                z_m=land_pt.z_m + dir_z * dist,
                vx_mps=dir_x * speed,
                vy_mps=0.0,
                vz_mps=dir_z * speed,
                speed_mps=speed,
            )
        )
    return points, roll_dist


def simulate_shot(
    shot: dict,
    env: Environment | None = None,
    *,
    dt: float = 0.01,
    sample_dt: float = 0.02,
    max_time_s: float = 15.0,
) -> FlightResult:
    """Simulate 3D golf ball flight from a decoded Garmin R10 shot dict.

    Accepts either a full event dict (`{"shot": {"ball": ...}}`) or a shot dict
    (`{"ball": ...}`) or a bare ball dict (`{"speed_mps": ...}`).
    """
    env = env or Environment()
    shot_obj = shot.get("shot", shot)
    ball = shot_obj.get("ball", shot_obj)
    club = shot_obj.get("club") or {}
    swing = shot_obj.get("swing") or {}

    speed_mps = float(ball.get("speed_mps") or 0.0)
    launch_angle_deg = float(ball.get("launch_angle_deg") or 0.0)
    launch_dir_deg = float(ball.get("launch_direction_deg") or 0.0)
    total_spin_rpm = float(ball.get("total_spin_rpm") or 0.0)
    spin_axis_deg = float(ball.get("spin_axis_deg") or 0.0)

    if env.flip_launch_direction:
        launch_dir_deg = -launch_dir_deg
    if env.flip_spin_axis:
        spin_axis_deg = -spin_axis_deg

    # Club & swing derived metrics
    club_speed = club.get("speed_mps")
    smash_factor = (
        speed_mps / float(club_speed)
        if club_speed and float(club_speed) > 0.1 and speed_mps > 0
        else None
    )
    face_deg = club.get("face_deg")
    path_deg = club.get("path_deg")
    face_to_path = (
        float(face_deg) - float(path_deg) if face_deg is not None and path_deg is not None else None
    )

    bs_start = swing.get("backswing_start_ms")
    ds_start = swing.get("downswing_start_ms")
    impact = swing.get("impact_ms")
    backswing_ms = (
        int(ds_start - bs_start)
        if bs_start is not None and ds_start is not None and ds_start > bs_start
        else None
    )
    downswing_ms = (
        int(impact - ds_start)
        if ds_start is not None and impact is not None and impact > ds_start
        else None
    )
    swing_tempo = (
        backswing_ms / downswing_ms
        if backswing_ms is not None and downswing_ms is not None and downswing_ms > 0
        else None
    )

    spin_axis_rad = math.radians(spin_axis_deg)
    backspin_rpm = total_spin_rpm * math.cos(spin_axis_rad)
    sidespin_rpm = total_spin_rpm * math.sin(spin_axis_rad)

    # Guard against zero-speed or downward-only degenerate shots
    if speed_mps <= 0.1:
        origin = TrajectoryPoint(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        return FlightResult(
            points=[origin],
            rollout_points=[],
            metrics=FlightMetrics(
                carry_m=0.0,
                total_m=0.0,
                offline_m=0.0,
                apex_m=0.0,
                apex_t_s=0.0,
                apex_z_m=0.0,
                flight_time_s=0.0,
                landing_angle_deg=0.0,
                landing_speed_mps=0.0,
                max_curve_m=0.0,
                backspin_rpm=backspin_rpm,
                sidespin_rpm=sidespin_rpm,
                smash_factor=smash_factor,
                face_to_path_deg=face_to_path,
                backswing_ms=backswing_ms,
                downswing_ms=downswing_ms,
                swing_tempo=swing_tempo,
            ),
            environment=env,
        )

    v_rad = math.radians(max(0.5, launch_angle_deg))
    h_rad = math.radians(launch_dir_deg)

    x, y, z = 0.0, 0.0, 0.0
    vx = speed_mps * math.cos(v_rad) * math.sin(h_rad)
    vy = speed_mps * math.sin(v_rad)
    vz = speed_mps * math.cos(v_rad) * math.cos(h_rad)

    # Spin angular velocity vector in world coordinates
    # Backspin aligns with -u_right = (-cos(h), 0, sin(h)); sidespin aligns with +u_up = (0, 1, 0)
    omega0 = total_spin_rpm * (2.0 * math.pi / 60.0)
    wx0 = -omega0 * math.cos(spin_axis_rad) * math.cos(h_rad)
    wy0 = omega0 * math.sin(spin_axis_rad)
    wz0 = omega0 * math.cos(spin_axis_rad) * math.sin(h_rad)

    rho = env.air_density_kg_m3
    wind = env.wind_vector_mps

    t = 0.0
    next_sample_t = sample_dt
    points: list[TrajectoryPoint] = [TrajectoryPoint(0.0, 0.0, 0.0, 0.0, vx, vy, vz, speed_mps)]

    apex_m = 0.0
    apex_t_s = 0.0
    apex_z_m = 0.0
    max_curve_m = 0.0

    # Launch line unit vector in horizontal plane for measuring lateral curve
    launch_ux = math.sin(h_rad)
    launch_uz = math.cos(h_rad)

    while t < max_time_s:
        decay = math.exp(-t / SPIN_DECAY_TAU_S)
        wx, wy, wz = wx0 * decay, wy0 * decay, wz0 * decay

        # 4th-order Runge-Kutta (RK4) integration
        ax1, ay1, az1 = _acceleration(vx, vy, vz, wx, wy, wz, rho, wind)

        vx2 = vx + 0.5 * dt * ax1
        vy2 = vy + 0.5 * dt * ay1
        vz2 = vz + 0.5 * dt * az1
        ax2, ay2, az2 = _acceleration(vx2, vy2, vz2, wx, wy, wz, rho, wind)

        vx3 = vx + 0.5 * dt * ax2
        vy3 = vy + 0.5 * dt * ay2
        vz3 = vz + 0.5 * dt * az2
        ax3, ay3, az3 = _acceleration(vx3, vy3, vz3, wx, wy, wz, rho, wind)

        vx4 = vx + dt * ax3
        vy4 = vy + dt * ay3
        vz4 = vz + dt * az3
        ax4, ay4, az4 = _acceleration(vx4, vy4, vz4, wx, wy, wz, rho, wind)

        nx = x + (dt / 6.0) * (vx + 2.0 * vx2 + 2.0 * vx3 + vx4)
        ny = y + (dt / 6.0) * (vy + 2.0 * vy2 + 2.0 * vy3 + vy4)
        nz = z + (dt / 6.0) * (vz + 2.0 * vz2 + 2.0 * vz3 + vz4)

        nvx = vx + (dt / 6.0) * (ax1 + 2.0 * ax2 + 2.0 * ax3 + ax4)
        nvy = vy + (dt / 6.0) * (ay1 + 2.0 * ay2 + 2.0 * ay3 + ay4)
        nvz = vz + (dt / 6.0) * (az1 + 2.0 * az2 + 2.0 * az3 + az4)
        nt = t + dt

        if ny > apex_m:
            apex_m = ny
            apex_t_s = nt
            apex_z_m = nz

        # Signed perpendicular curve away from initial launch line (+right, -left)
        curve = nx * launch_uz - nz * launch_ux
        if abs(curve) > abs(max_curve_m):
            max_curve_m = curve

        if ny <= 0.0 and nt > dt:
            # Linear interpolation to exact ground contact (y = 0)
            frac = y / (y - ny) if (y - ny) > 1e-9 else 1.0
            lt = t + frac * dt
            lx = x + frac * (nx - x)
            lz = z + frac * (nz - z)
            lvx = vx + frac * (nvx - vx)
            lvy = vy + frac * (nvy - vy)
            lvz = vz + frac * (nvz - vz)
            lspeed = math.sqrt(lvx * lvx + lvy * lvy + lvz * lvz)
            land_pt = TrajectoryPoint(lt, lx, 0.0, lz, lvx, lvy, lvz, lspeed)
            points.append(land_pt)
            break

        x, y, z = nx, ny, nz
        vx, vy, vz = nvx, nvy, nvz
        t = nt

        if t + 1e-9 >= next_sample_t:
            spd = math.sqrt(vx * vx + vy * vy + vz * vz)
            points.append(TrajectoryPoint(t, x, y, z, vx, vy, vz, spd))
            next_sample_t += sample_dt

    land = points[-1]
    carry_m = math.hypot(land.x_m, land.z_m)
    horiz_land_speed = math.hypot(land.vx_mps, land.vz_mps)
    landing_angle_deg = math.degrees(math.atan2(abs(land.vy_mps), max(1e-6, horiz_land_speed)))

    rollout_points, roll_dist = _estimate_rollout(land, landing_angle_deg, backspin_rpm)
    total_m = carry_m + roll_dist

    metrics = FlightMetrics(
        carry_m=carry_m,
        total_m=total_m,
        offline_m=land.x_m,
        apex_m=apex_m,
        apex_t_s=apex_t_s,
        apex_z_m=apex_z_m,
        flight_time_s=land.t_s,
        landing_angle_deg=landing_angle_deg,
        landing_speed_mps=land.speed_mps,
        max_curve_m=max_curve_m,
        backspin_rpm=backspin_rpm,
        sidespin_rpm=sidespin_rpm,
        smash_factor=smash_factor,
        face_to_path_deg=face_to_path,
        backswing_ms=backswing_ms,
        downswing_ms=downswing_ms,
        swing_tempo=swing_tempo,
    )
    return FlightResult(
        points=points,
        rollout_points=rollout_points,
        metrics=metrics,
        environment=env,
    )
