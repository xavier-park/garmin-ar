"""Randomized pitching/chipping ladder game engine for Garmin Approach R10 practice."""

from __future__ import annotations

import json
import math
import random
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .flight import YARDS_PER_METER

DEFAULT_HISTORY_PATH = Path.home() / ".cache" / "r10-lab" / "ladder_history.json"
MAX_HISTORY_ENTRIES = 20

VALID_ORDERS = ("random", "ascending", "descending")
VALID_MODES = ("ladder", "combine")
VALID_METRICS = ("carry", "total")


def _yd_to_m(yards: float) -> float:
    return round(yards / YARDS_PER_METER, 2)


def _clamp_int(value: Any, low: int, high: int, default: int) -> int:
    if value is None or value == "":
        return default
    try:
        parsed = int(round(float(value)))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid integer value: {value!r}") from exc
    return max(low, min(high, parsed))


def _clamp_float(value: Any, low: float, high: float, default: float) -> float:
    if value is None or value == "":
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid numeric value: {value!r}") from exc
    if not math.isfinite(parsed):
        raise ValueError(f"non-finite numeric value: {value!r}")
    return max(low, min(high, parsed))


@dataclass(frozen=True)
class LadderConfig:
    """Configuration for a pitching/chipping ladder or combine session."""

    min_yd: int = 20
    max_yd: int = 60
    rungs: int = 9
    order: str = "random"
    tolerance_yd: float = 3.0
    mode: str = "ladder"
    metric: str = "carry"
    check_offline: bool = False
    seed: int | None = None

    def __post_init__(self) -> None:
        min_yd = _clamp_int(self.min_yd, 5, 250, 20)
        max_yd = _clamp_int(self.max_yd, min_yd + 1, 350, max(60, min_yd + 1))
        rungs = _clamp_int(self.rungs, 1, 25, 9)
        tolerance_yd = round(_clamp_float(self.tolerance_yd, 0.5, 20.0, 3.0), 2)

        order = str(self.order or "random").strip().lower()
        if order not in VALID_ORDERS:
            order = "random"

        mode = str(self.mode or "ladder").strip().lower()
        if mode not in VALID_MODES:
            mode = "ladder"

        metric = str(self.metric or "carry").strip().lower()
        if metric not in VALID_METRICS:
            metric = "carry"

        seed: int | None
        if self.seed is None or self.seed == "":
            seed = None
        else:
            seed = int(self.seed)

        object.__setattr__(self, "min_yd", min_yd)
        object.__setattr__(self, "max_yd", max_yd)
        object.__setattr__(self, "rungs", rungs)
        object.__setattr__(self, "order", order)
        object.__setattr__(self, "tolerance_yd", tolerance_yd)
        object.__setattr__(self, "mode", mode)
        object.__setattr__(self, "metric", metric)
        object.__setattr__(self, "check_offline", bool(self.check_offline))
        object.__setattr__(self, "seed", seed)

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> LadderConfig:
        """Build a clamped LadderConfig from an untrusted JSON payload."""
        if not isinstance(data, dict):
            return cls()
        return cls(
            min_yd=data.get("min_yd", 20),
            max_yd=data.get("max_yd", 60),
            rungs=data.get("rungs", 9),
            order=data.get("order", "random"),
            tolerance_yd=data.get("tolerance_yd", 3.0),
            mode=data.get("mode", "ladder"),
            metric=data.get("metric", "carry"),
            check_offline=bool(data.get("check_offline", False)),
            seed=data.get("seed"),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "min_yd": self.min_yd,
            "max_yd": self.max_yd,
            "rungs": self.rungs,
            "order": self.order,
            "tolerance_yd": self.tolerance_yd,
            "mode": self.mode,
            "metric": self.metric,
            "check_offline": self.check_offline,
        }


def _order_penalty(seq: list[int], min_gap: int = 3) -> tuple[int, int, int]:
    """Score adjacent-target spacing (lower is better)."""
    if len(seq) < 2:
        return (0, 0, 0)
    diffs = [abs(seq[i + 1] - seq[i]) for i in range(len(seq) - 1)]
    same_adj = sum(1 for d in diffs if d == 0)
    near_adj = sum(1 for d in diffs if d < min_gap)
    return (same_adj, near_adj, -min(diffs))


def _greedy_spaced_order(values: list[int], rng: random.Random, min_gap: int = 3) -> list[int]:
    """Construct a randomized ordering that prefers adjacent steps >= min_gap."""
    remaining = list(values)
    rng.shuffle(remaining)
    ordered = [remaining.pop()]
    while remaining:
        prev = ordered[-1]
        far = [i for i, v in enumerate(remaining) if abs(v - prev) >= min_gap]
        if far:
            idx = rng.choice(far)
        else:
            diff = [i for i, v in enumerate(remaining) if v != prev]
            idx = rng.choice(diff) if diff else rng.randrange(len(remaining))
        ordered.append(remaining.pop(idx))
    return ordered


def _shuffle_well_spaced(values: list[int], rng: random.Random, min_gap: int = 3) -> list[int]:
    """Shuffle values while avoiding back-to-back identical or near-identical targets."""
    if len(values) <= 1:
        return list(values)

    best = list(values)
    rng.shuffle(best)
    best_pen = _order_penalty(best, min_gap=min_gap)
    if best_pen[1] == 0:
        return best

    for _ in range(63):
        candidate = list(values)
        rng.shuffle(candidate)
        pen = _order_penalty(candidate, min_gap=min_gap)
        if pen < best_pen:
            best = candidate
            best_pen = pen
            if best_pen[1] == 0:
                return best

    for _ in range(24):
        candidate = _greedy_spaced_order(values, rng, min_gap=min_gap)
        pen = _order_penalty(candidate, min_gap=min_gap)
        if pen < best_pen:
            best = candidate
            best_pen = pen
            if best_pen[1] == 0:
                return best

    return best


def generate_targets(config: LadderConfig) -> list[int]:
    """Generate integer target yardages for the ladder according to config."""
    lo = config.min_yd
    hi = config.max_yd
    n = config.rungs
    span = hi - lo + 1

    if config.order in ("ascending", "descending"):
        if n == 1:
            targets = [round((lo + hi) / 2)]
        else:
            targets = [round(lo + i * (hi - lo) / (n - 1)) for i in range(n)]
        if config.order == "descending":
            targets.reverse()
        return targets

    rng = random.Random(config.seed)
    if n == 1:
        return [rng.randint(lo, hi)]

    def sample_stratified() -> list[int]:
        if span >= n:
            picks: list[int] = []
            for i in range(n):
                b_start = lo + (i * span) // n
                b_end = lo + ((i + 1) * span) // n - 1
                picks.append(rng.randint(b_start, b_end))
            return picks

        full_sets = n // span
        remainder = n % span
        picks = list(range(lo, hi + 1)) * full_sets
        if remainder:
            picks.extend(rng.sample(range(lo, hi + 1), remainder))
        return picks

    best_ordered: list[int] = []
    best_pen: tuple[int, int, int] | None = None
    attempts = 8 if (hi - lo) >= 3 else 1
    for _ in range(attempts):
        sampled = sample_stratified()
        ordered = _shuffle_well_spaced(sampled, rng, min_gap=3)
        pen = _order_penalty(ordered, min_gap=3)
        if best_pen is None or pen < best_pen:
            best_ordered = ordered
            best_pen = pen
        if best_pen[1] == 0:
            break

    return best_ordered


def score_points(proximity_yd: float, tolerance_yd: float) -> int:
    """Compute a 0..100 integer precision score from 2D proximity to target."""
    if proximity_yd <= 0.35:
        return 100
    scale = max(2.0, tolerance_yd * 1.4)
    raw = 100.0 * math.exp(-0.5 * (proximity_yd / scale) ** 1.6)
    return max(0, min(100, int(round(raw))))


@dataclass
class LadderRung:
    """Single target rung within a ladder session."""

    index: int
    target_yd: int
    status: str = "pending"
    attempts: list[dict[str, Any]] = field(default_factory=list)
    best_proximity_yd: float | None = None

    @property
    def target_m(self) -> float:
        return _yd_to_m(self.target_yd)

    def to_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "target_yd": self.target_yd,
            "target_m": self.target_m,
            "status": self.status,
            "attempts": [dict(a) for a in self.attempts],
            "best_proximity_yd": (
                round(self.best_proximity_yd, 2) if self.best_proximity_yd is not None else None
            ),
        }


class LadderGame:
    """Mutable state machine for an active pitching/chipping ladder session."""

    def __init__(self, config: LadderConfig, *, session_id: str | None = None):
        self.id = session_id or f"ladder-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"
        self.config = config
        targets = generate_targets(config)
        self.rungs: list[LadderRung] = [
            LadderRung(index=idx, target_yd=yd, status="active" if idx == 0 else "pending")
            for idx, yd in enumerate(targets)
        ]
        self.status: str = "playing"
        self.current_index: int = 0
        self.last_result: dict[str, Any] | None = None

        self._total_shots = 0
        self._hits = 0
        self._streak = 0
        self._best_streak = 0
        self._total_points = 0
        self._sum_proximity_yd = 0.0
        self._sum_error_yd = 0.0

    @property
    def is_playing(self) -> bool:
        return self.status == "playing"

    @property
    def total_shots(self) -> int:
        return self._total_shots

    @property
    def current_rung(self) -> LadderRung | None:
        if self.status != "playing":
            return None
        if 0 <= self.current_index < len(self.rungs):
            return self.rungs[self.current_index]
        return None

    def record_shot(
        self,
        *,
        shot_id: Any,
        label: str,
        carry_yd: float,
        total_yd: float,
        offline_yd: float,
    ) -> dict[str, Any] | None:
        """Score a shot against the active rung and advance state if applicable."""
        rung = self.current_rung
        if rung is None:
            return None

        target_yd = rung.target_yd
        actual_yd = carry_yd if self.config.metric == "carry" else total_yd
        error_yd = actual_yd - target_yd
        proximity_yd = math.hypot(error_yd, offline_yd)
        proximity_ft = proximity_yd * 3.0

        if self.config.check_offline:
            hit = proximity_yd <= self.config.tolerance_yd
        else:
            hit = abs(error_yd) <= self.config.tolerance_yd

        bullseye = hit and (proximity_yd <= max(1.0, self.config.tolerance_yd * 0.5))
        points = score_points(proximity_yd, self.config.tolerance_yd)

        self._total_shots += 1
        self._total_points += points
        self._sum_proximity_yd += proximity_yd
        self._sum_error_yd += error_yd
        if hit:
            self._hits += 1
            self._streak += 1
            if self._streak > self._best_streak:
                self._best_streak = self._streak
        else:
            self._streak = 0

        if rung.best_proximity_yd is None or proximity_yd < rung.best_proximity_yd:
            rung.best_proximity_yd = proximity_yd

        advanced = False
        completed = False
        if self.config.mode == "combine":
            rung.status = "cleared" if hit else "missed"
            advanced = True
        elif hit:
            rung.status = "cleared"
            advanced = True
        else:
            rung.status = "active"

        if advanced:
            if self.current_index + 1 < len(self.rungs):
                self.current_index += 1
                self.rungs[self.current_index].status = "active"
            else:
                self.current_index = len(self.rungs)
                self.status = "completed"
                completed = True

        result = {
            "shot_id": shot_id,
            "label": label,
            "target_yd": target_yd,
            "actual_yd": round(actual_yd, 2),
            "carry_yd": round(carry_yd, 2),
            "total_yd": round(total_yd, 2),
            "offline_yd": round(offline_yd, 2),
            "error_yd": round(error_yd, 2),
            "proximity_yd": round(proximity_yd, 2),
            "proximity_ft": round(proximity_ft, 1),
            "hit": hit,
            "bullseye": bullseye,
            "points": points,
            "advanced": advanced,
            "completed": completed,
        }
        rung.attempts.append(result)
        self.last_result = result
        return result

    def skip_rung(self) -> bool:
        """Mark the active rung as skipped and advance (returning True if session completed)."""
        rung = self.current_rung
        if rung is None:
            return False

        rung.status = "skipped"
        self._streak = 0
        self.last_result = None

        if self.current_index + 1 < len(self.rungs):
            self.current_index += 1
            self.rungs[self.current_index].status = "active"
            return False

        self.current_index = len(self.rungs)
        self.status = "completed"
        return True

    def stats_dict(self) -> dict[str, Any]:
        rungs_cleared = sum(1 for r in self.rungs if r.status == "cleared")
        n = self._total_shots
        return {
            "rungs_cleared": rungs_cleared,
            "rungs_total": len(self.rungs),
            "total_shots": n,
            "hits": self._hits,
            "hit_rate_pct": round((self._hits / n) * 100.0, 1) if n > 0 else 0.0,
            "streak": self._streak,
            "best_streak": self._best_streak,
            "total_points": self._total_points,
            "avg_proximity_yd": round(self._sum_proximity_yd / n, 2) if n > 0 else None,
            "avg_proximity_ft": round((self._sum_proximity_yd * 3.0) / n, 1) if n > 0 else None,
            "avg_error_yd": round(self._sum_error_yd / n, 2) if n > 0 else None,
        }

    def history_entry(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "completed_at": datetime.now(UTC).isoformat(),
            "config": self.config.to_dict(),
            "stats": self.stats_dict(),
            "targets_yd": [r.target_yd for r in self.rungs],
        }


class LadderManager:
    """Thread-safe manager for the active ladder game and completed session history."""

    def __init__(self, history_path: Path | None = None):
        self._lock = threading.RLock()
        self.history_path = history_path or DEFAULT_HISTORY_PATH
        self._session: LadderGame | None = None
        self._history: list[dict[str, Any]] = self._load_history()

    def _load_history(self) -> list[dict[str, Any]]:
        try:
            if not self.history_path.is_file():
                return []
            raw = json.loads(self.history_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(raw, list):
            return []
        return [item for item in raw if isinstance(item, dict)][:MAX_HISTORY_ENTRIES]

    def _save_history(self) -> None:
        try:
            self.history_path.parent.mkdir(parents=True, exist_ok=True)
            self.history_path.write_text(
                json.dumps(self._history[:MAX_HISTORY_ENTRIES], indent=2),
                encoding="utf-8",
            )
        except OSError:
            pass

    def _record_completed_session(self, session: LadderGame) -> None:
        entry = session.history_entry()
        self._history = [entry, *self._history][:MAX_HISTORY_ENTRIES]
        self._save_history()

    @property
    def is_active(self) -> bool:
        """True when a ladder game is actively playing and accepting shots."""
        with self._lock:
            return self._session is not None and self._session.is_playing

    @property
    def shot_count(self) -> int:
        with self._lock:
            return self._session.total_shots if self._session is not None else 0

    def start(self, config_dict: dict[str, Any] | None = None) -> dict[str, Any]:
        """Start a new active ladder session and return its state dict."""
        config = LadderConfig.from_dict(config_dict)
        with self._lock:
            self._session = LadderGame(config)
            return self._state_dict_locked()

    def record_shot(
        self,
        shot_id: Any,
        label: str,
        carry_yd: float,
        total_yd: float,
        offline_yd: float,
    ) -> dict[str, Any] | None:
        """Record a shot in the active game, returning updated state or None if not playing."""
        with self._lock:
            session = self._session
            if session is None or not session.is_playing:
                return None
            result = session.record_shot(
                shot_id=shot_id,
                label=label,
                carry_yd=float(carry_yd),
                total_yd=float(total_yd),
                offline_yd=float(offline_yd),
            )
            if result is None:
                return None
            if result["completed"]:
                self._record_completed_session(session)
            return self._state_dict_locked()

    def record_traced_shot(self, traced: dict[str, Any]) -> dict[str, Any] | None:
        """Extract flight metrics from a traced R10 shot dict and score it."""
        if not isinstance(traced, dict):
            return None
        flight = traced.get("flight")
        if not isinstance(flight, dict):
            return None
        metrics = flight.get("metrics")
        if not isinstance(metrics, dict) or "carry_yd" not in metrics:
            return None
        try:
            carry_yd = float(metrics["carry_yd"])
            total_yd = float(metrics.get("total_yd", carry_yd))
            offline_yd = float(metrics.get("offline_yd", 0.0))
        except (TypeError, ValueError):
            return None

        shot_obj = traced.get("shot") if isinstance(traced.get("shot"), dict) else {}
        shot_id = traced.get("id")
        if shot_id is None:
            shot_id = shot_obj.get("shot_id")
        label = str(
            traced.get("label") or (f"Shot #{shot_id}" if shot_id is not None else "Live Shot")
        )
        return self.record_shot(
            shot_id=shot_id,
            label=label,
            carry_yd=carry_yd,
            total_yd=total_yd,
            offline_yd=offline_yd,
        )

    def skip_rung(self) -> dict[str, Any]:
        """Skip the currently active rung (completing the game if it was the last)."""
        with self._lock:
            session = self._session
            if session is not None and session.is_playing:
                completed = session.skip_rung()
                if completed:
                    self._record_completed_session(session)
            return self._state_dict_locked()

    def end(self) -> dict[str, Any]:
        """Clear the active session and return the idle state dict."""
        with self._lock:
            self._session = None
            return self._state_dict_locked()

    def state_dict(self) -> dict[str, Any]:
        with self._lock:
            return self._state_dict_locked()

    def _state_dict_locked(self) -> dict[str, Any]:
        history_copy = [dict(h) for h in self._history]
        session = self._session
        if session is None:
            return {
                "active": False,
                "status": "idle",
                "current_target_yd": None,
                "current_target_m": None,
                "rungs": [],
                "stats": None,
                "last_result": None,
                "history": history_copy,
            }

        cur = session.current_rung
        return {
            "active": True,
            "id": session.id,
            "config": session.config.to_dict(),
            "status": session.status,
            "current_index": session.current_index,
            "current_target_yd": cur.target_yd if cur is not None else None,
            "current_target_m": cur.target_m if cur is not None else None,
            "rungs": [r.to_dict() for r in session.rungs],
            "stats": session.stats_dict(),
            "last_result": dict(session.last_result) if session.last_result is not None else None,
            "history": history_copy,
        }
