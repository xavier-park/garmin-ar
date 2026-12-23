"""Load Garmin R10 shots, simulate trajectories, and serve the Shot Tracer web app."""

from __future__ import annotations

import asyncio
import json
import math
import mimetypes
import queue
import ssl
import sys
import tempfile
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from . import ar, ble
from . import protocol as p
from .capture import default_path, replay
from .flight import MPH_PER_MPS, YARDS_PER_METER, Environment, simulate_shot
from .ladder import LadderManager
from .session import Decoder

WEB_DIR = Path(__file__).resolve().parent / "web"
MAX_RETAINED_SHOTS = 25
RECENT_SHOTS_FILENAME = "recent_shots.json"
KNOWN_DEVICES_PATH = Path.home() / ".cache" / "r10-lab" / "known_devices.json"

PRESET_SHOTS: list[dict[str, Any]] = [
    {
        "id": "preset-driver-fade",
        "label": "Reference: Driver Power Fade",
        "source": "preset",
        "source_kind": "preset",
        "t_ms": None,
        "shot": {
            "shot_id": 9001,
            "shot_type": 1,
            "ball": {
                "speed_mps": 74.7,
                "launch_angle_deg": 11.2,
                "launch_direction_deg": -2.4,
                "total_spin_rpm": 2650.0,
                "spin_axis_deg": 9.5,
            },
            "club": {
                "speed_mps": 50.2,
                "face_deg": -1.8,
                "path_deg": -4.6,
                "attack_deg": 2.4,
            },
            "swing": {
                "backswing_start_ms": 1000,
                "downswing_start_ms": 1820,
                "impact_ms": 2085,
                "follow_through_end_ms": 2540,
            },
        },
    },
    {
        "id": "preset-7i-draw",
        "label": "Reference: 7-Iron High Draw",
        "source": "preset",
        "source_kind": "preset",
        "t_ms": None,
        "shot": {
            "shot_id": 9002,
            "shot_type": 1,
            "ball": {
                "speed_mps": 53.6,
                "launch_angle_deg": 16.3,
                "launch_direction_deg": 2.1,
                "total_spin_rpm": 6850.0,
                "spin_axis_deg": -8.2,
            },
            "club": {
                "speed_mps": 40.3,
                "face_deg": 1.6,
                "path_deg": 4.2,
                "attack_deg": -4.1,
            },
            "swing": {
                "backswing_start_ms": 1000,
                "downswing_start_ms": 1790,
                "impact_ms": 2050,
                "follow_through_end_ms": 2480,
            },
        },
    },
    {
        "id": "preset-pw-stock",
        "label": "Reference: Pitching Wedge Stock",
        "source": "preset",
        "source_kind": "preset",
        "t_ms": None,
        "shot": {
            "shot_id": 9003,
            "shot_type": 1,
            "ball": {
                "speed_mps": 45.6,
                "launch_angle_deg": 24.2,
                "launch_direction_deg": -0.6,
                "total_spin_rpm": 9200.0,
                "spin_axis_deg": 1.4,
            },
            "club": {
                "speed_mps": 37.1,
                "face_deg": -0.5,
                "path_deg": -1.1,
                "attack_deg": -5.2,
            },
            "swing": {
                "backswing_start_ms": 1000,
                "downswing_start_ms": 1740,
                "impact_ms": 1995,
                "follow_through_end_ms": 2410,
            },
        },
    },
]


def _normalize_shot_item(
    item: dict[str, Any],
    *,
    source: str,
    source_kind: str,
    index: int,
) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None

    # Preserve already-normalized records stored in captures/recent_shots.json
    if (
        isinstance(item.get("id"), str)
        and isinstance(item.get("label"), str)
        and isinstance(item.get("shot"), dict)
        and isinstance(item["shot"].get("ball"), dict)
    ):
        return {
            "id": item["id"],
            "label": item["label"],
            "source": str(item.get("source") or source),
            "source_kind": str(item.get("source_kind") or source_kind),
            "t_ms": item.get("t_ms"),
            "shot": item["shot"],
        }

    if "shot" in item and isinstance(item["shot"], dict):
        shot_obj = item["shot"]
        t_ms = item.get("t_ms")
    elif "ball" in item and isinstance(item["ball"], dict):
        shot_obj = item
        t_ms = None
    else:
        return None

    if not isinstance(shot_obj.get("ball"), dict):
        return None

    shot_id = shot_obj.get("shot_id")
    stem = Path(source).name
    if stem.endswith(".shot.json"):
        stem = stem[: -len(".shot.json")]
    elif stem.endswith(".jsonl"):
        stem = stem[: -len(".jsonl")]
    elif stem.endswith(".json"):
        stem = stem[: -len(".json")]

    tag = f"#{shot_id}" if shot_id is not None else f"#{index + 1}"
    prefix = "R10 Capture" if source_kind == "capture" else "Example"
    if source_kind == "upload":
        prefix = "Uploaded"
    elif source_kind == "live":
        prefix = "Live Shot"

    return {
        "id": f"{source_kind}-{stem}-{shot_id if shot_id is not None else index}-{index}",
        "label": f"{prefix} {tag} ({stem})",
        "source": source,
        "source_kind": source_kind,
        "t_ms": t_ms,
        "shot": shot_obj,
    }


def _classify_source(path: Path) -> str:
    parts = {part.lower() for part in path.parts}
    if "examples" in parts or "synthetic" in path.name.lower():
        return "example"
    return "capture"


def load_shots_from_file(path: Path, *, source_kind: str | None = None) -> list[dict[str, Any]]:
    """Load decoded Garmin R10 shots from a .jsonl capture or .json shot file."""
    kind = source_kind or _classify_source(path)
    records: list[dict[str, Any]] = []

    if path.suffix.lower() == ".jsonl":
        idx = 0
        for event in replay(path):
            if "shot" in event:
                rec = _normalize_shot_item(
                    event,
                    source=str(path),
                    source_kind=kind,
                    index=idx,
                )
                if rec is not None:
                    records.append(rec)
                    idx += 1
    elif path.suffix.lower() == ".json":
        data = json.loads(path.read_text(encoding="utf-8"))
        items = data if isinstance(data, list) else [data]
        for idx, item in enumerate(items):
            rec = _normalize_shot_item(
                item,
                source=str(path),
                source_kind=kind,
                index=idx,
            )
            if rec is not None:
                records.append(rec)
    else:
        raise ValueError(f"unsupported shot file format: {path.suffix or path.name}")

    return records


def load_shots_from_paths(paths: list[Path]) -> list[dict[str, Any]]:
    """Load shots from a list of files and/or directories, deduplicating .jsonl/.shot.json pairs."""
    file_list: list[Path] = []
    for path in paths:
        if path.is_dir():
            # Prefer .jsonl captures first, then .json exports
            file_list.extend(sorted(path.glob("*.jsonl")))
            file_list.extend(sorted(path.glob("*.json")))
        elif path.is_file():
            file_list.append(path)
        else:
            raise FileNotFoundError(f"path not found: {path}")

    records: list[dict[str, Any]] = []
    seen_capture_keys: set[tuple[str, Any]] = set()

    for file_path in file_list:
        stem = file_path.name
        for suffix in (".shot.json", ".jsonl", ".json"):
            if stem.endswith(suffix):
                stem = stem[: -len(suffix)]
                break
        try:
            loaded = load_shots_from_file(file_path)
        except ValueError:
            continue
        for rec in loaded:
            shot_id = rec["shot"].get("shot_id")
            dedup_key = (stem, shot_id)
            if shot_id is not None and dedup_key in seen_capture_keys:
                continue
            seen_capture_keys.add(dedup_key)
            records.append(rec)

    return records


def _strip_flight(record: dict[str, Any]) -> dict[str, Any]:
    """Return a compact, persistable shot record without recomputable flight points."""
    return {
        "id": record["id"],
        "label": record["label"],
        "source": record.get("source", ""),
        "source_kind": record.get("source_kind", "capture"),
        "t_ms": record.get("t_ms"),
        "shot": record["shot"],
    }


def save_recent_shots(
    path: Path,
    records: list[dict[str, Any]],
    *,
    max_shots: int = MAX_RETAINED_SHOTS,
) -> list[dict[str, Any]]:
    """Atomically persist only the newest `max_shots` shot records to JSON."""
    trimmed = [_strip_flight(rec) for rec in records[:max_shots]]
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(trimmed, indent=2), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass
    return trimmed


def _load_cached_devices(cache_path: Path = KNOWN_DEVICES_PATH) -> list[dict[str, Any]]:
    try:
        if not cache_path.is_file():
            return []
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    return [d for d in raw if isinstance(d, dict) and d.get("address")]


def _save_cached_devices(
    devices: list[dict[str, Any]], cache_path: Path = KNOWN_DEVICES_PATH
) -> None:
    seen: dict[str, dict[str, Any]] = {}
    for dev in devices:
        addr = str(dev.get("address") or "").strip()
        if not addr or addr in seen:
            continue
        seen[addr] = {
            "address": addr,
            "name": str(dev.get("name") or "Approach R10"),
            "rssi": None,
            "is_r10": bool(dev.get("is_r10", True)),
            "saved": True,
        }
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(list(seen.values()), indent=2), encoding="utf-8")
        tmp.replace(cache_path)
    except OSError:
        pass


def _collect_newest_shots_from_dir(
    captures_dir: Path, *, max_shots: int = MAX_RETAINED_SHOTS
) -> list[dict[str, Any]]:
    """Collect up to `max_shots` most recent shots from captures_dir (newest first)."""
    if not captures_dir.is_dir():
        return []

    recent_file = captures_dir / RECENT_SHOTS_FILENAME
    raw_files = sorted(
        [
            p
            for p in list(captures_dir.glob("*.jsonl")) + list(captures_dir.glob("*.json"))
            if p.name != RECENT_SHOTS_FILENAME
        ],
        key=lambda p: (p.name, p.stat().st_mtime),
        reverse=True,
    )

    records: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_capture_keys: set[tuple[str, Any]] = set()

    def _add(rec: dict[str, Any], stem: str) -> None:
        if len(records) >= max_shots:
            return
        rec_id = str(rec.get("id") or "")
        shot_id = rec["shot"].get("shot_id")
        dedup_key = (stem, shot_id)
        if rec_id and rec_id in seen_ids:
            return
        if shot_id is not None and dedup_key in seen_capture_keys:
            return
        if rec_id:
            seen_ids.add(rec_id)
        if shot_id is not None:
            seen_capture_keys.add(dedup_key)
        records.append(rec)

    # First read any raw .jsonl/.shot.json files newest-first (and newest shot first inside each)
    for file_path in raw_files:
        if len(records) >= max_shots:
            break
        stem = file_path.name
        for suffix in (".shot.json", ".jsonl", ".json"):
            if stem.endswith(suffix):
                stem = stem[: -len(suffix)]
                break
        try:
            loaded = load_shots_from_file(file_path)
        except ValueError:
            continue
        for rec in reversed(loaded):
            _add(rec, stem)
            if len(records) >= max_shots:
                break

    # Then backfill from rolling recent_shots.json (already stored newest-first)
    if len(records) < max_shots and recent_file.is_file():
        try:
            loaded_recent = load_shots_from_file(recent_file)
        except ValueError:
            loaded_recent = []
        for rec in loaded_recent:
            src_name = Path(str(rec.get("source") or "")).name
            stem = src_name
            for suffix in (".shot.json", ".jsonl", ".json"):
                if stem.endswith(suffix):
                    stem = stem[: -len(suffix)]
                    break
            _add(rec, stem)
            if len(records) >= max_shots:
                break

    return records[:max_shots]


def compact_captures(
    captures_dir: Path,
    *,
    max_shots: int = MAX_RETAINED_SHOTS,
    keep_files: set[Path] | None = None,
    device_cache_path: Path | None = KNOWN_DEVICES_PATH,
) -> list[dict[str, Any]]:
    """Compact captures_dir down to at most `max_shots` in recent_shots.json and prune old files."""
    if not captures_dir.is_dir():
        return []

    # Preserve known R10 BLE addresses before pruning old .jsonl headers
    if device_cache_path is not None:
        discovered = discover_known_devices(captures_dir.parent, cache_path=device_cache_path)
        if discovered:
            _save_cached_devices(discovered, cache_path=device_cache_path)

    newest = _collect_newest_shots_from_dir(captures_dir, max_shots=max_shots)
    recent_file = captures_dir / RECENT_SHOTS_FILENAME
    if newest:
        save_recent_shots(recent_file, newest, max_shots=max_shots)

    protected = {p.resolve() for p in (keep_files or set())}
    protected.add(recent_file.resolve())

    for old_file in list(captures_dir.glob("*.jsonl")) + list(captures_dir.glob("*.json")):
        if old_file.resolve() in protected:
            continue
        try:
            old_file.unlink()
        except OSError:
            pass

    return newest


def discover_default_shots(
    base_dir: Path | None = None,
    *,
    max_shots: int = MAX_RETAINED_SHOTS,
    compact: bool = False,
) -> list[dict[str, Any]]:
    """Discover up to `max_shots` newest shots from captures/ (and examples/ if room remains)."""
    root = base_dir or Path.cwd()
    captures_dir = root / "captures"
    examples_dir = root / "examples"

    shots: list[dict[str, Any]] = []
    if captures_dir.is_dir():
        if compact:
            shots = compact_captures(captures_dir, max_shots=max_shots)
        else:
            shots = _collect_newest_shots_from_dir(captures_dir, max_shots=max_shots)

    if len(shots) < max_shots and examples_dir.is_dir():
        remaining = max_shots - len(shots)
        example_shots = load_shots_from_paths([examples_dir])
        shots.extend(example_shots[:remaining])

    return shots[:max_shots]


def parse_uploaded_text(filename: str, content: str) -> list[dict[str, Any]]:
    """Parse uploaded .jsonl or .json shot content into normalized shot records."""
    suffix = Path(filename).suffix.lower() or ".json"
    if suffix not in (".jsonl", ".json"):
        raise ValueError("Please upload a .jsonl capture or .json/.shot.json file.")
    with tempfile.NamedTemporaryFile("w", suffix=suffix, encoding="utf-8", delete=True) as tmp:
        tmp.write(content)
        tmp.flush()
        tmp_path = Path(tmp.name)
        records = load_shots_from_file(tmp_path, source_kind="upload")

    stem = Path(filename).name
    for ext in (".shot.json", ".jsonl", ".json"):
        if stem.endswith(ext):
            stem = stem[: -len(ext)]
            break
    for idx, rec in enumerate(records):
        shot_id = rec["shot"].get("shot_id")
        tag = f"#{shot_id}" if shot_id is not None else f"#{idx + 1}"
        rec["source"] = filename
        rec["id"] = f"upload-{stem}-{shot_id if shot_id is not None else idx}-{idx}"
        rec["label"] = f"Uploaded {tag} ({stem})"
    return records


def environment_from_dict(data: dict[str, Any] | None) -> Environment:
    """Build an Environment from a JSON payload with safe defaults."""
    if not isinstance(data, dict):
        return Environment()
    return Environment(
        altitude_m=float(data.get("altitude_m", 0.0)),
        temperature_c=float(data.get("temperature_c", 20.0)),
        wind_speed_mps=float(data.get("wind_speed_mps", 0.0)),
        wind_direction_deg=float(data.get("wind_direction_deg", 0.0)),
        flip_launch_direction=bool(data.get("flip_launch_direction", False)),
        flip_spin_axis=bool(data.get("flip_spin_axis", False)),
    )


def trace_record(record: dict[str, Any], env: Environment | None = None) -> dict[str, Any]:
    """Attach simulated flight trajectory and metrics to a shot record."""
    result = simulate_shot(record["shot"], env)
    return {**record, "flight": result.to_dict()}


def format_summary_table(traced_shots: list[dict[str, Any]]) -> str:
    """Render a compact ASCII summary table of traced shots for CLI output."""
    if not traced_shots:
        return "No shots found."
    header = (
        f"{'Shot':36s} {'Ball':>8s} {'Launch':>7s} {'Spin':>7s} "
        f"{'Carry':>8s} {'Total':>8s} {'Apex':>7s} {'Off':>8s} {'Time':>6s}"
    )
    lines = [header, "-" * len(header)]
    for rec in traced_shots:
        ball = rec["shot"].get("ball") or {}
        m = rec["flight"]["metrics"]
        ball_mph = float(ball.get("speed_mps") or 0.0) * MPH_PER_MPS
        launch = float(ball.get("launch_angle_deg") or 0.0)
        spin = float(ball.get("total_spin_rpm") or 0.0)
        label = rec["label"][:36]
        off = m["offline_yd"]
        off_str = f"{abs(off):.1f}{'R' if off > 0.05 else 'L' if off < -0.05 else ''}"
        lines.append(
            f"{label:36s} {ball_mph:5.1f}mph {launch:6.1f}° {spin:6.0f}r "
            f"{m['carry_yd']:6.1f}yd {m['total_yd']:6.1f}yd {m['apex_yd']:5.1f}yd "
            f"{off_str:>8s} {m['flight_time_s']:5.2f}s"
        )
    return "\n".join(lines)


class LiveBroker:
    """Thread-safe Server-Sent Events broker for streaming live R10 shots and status."""

    def __init__(self, mode: str = "offline", detail: str = "Offline replay mode"):
        self._lock = threading.Lock()
        self._subscribers: set[queue.Queue[tuple[str, dict[str, Any]]]] = set()
        self._live_counter = 0
        self._seen_live_shots: set[tuple[str, Any]] = set()
        self.status: dict[str, str] = {"mode": mode, "state": "idle", "detail": detail}

    def subscribe(self) -> queue.Queue[tuple[str, dict[str, Any]]]:
        q: queue.Queue[tuple[str, dict[str, Any]]] = queue.Queue(maxsize=64)
        with self._lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[tuple[str, dict[str, Any]]]) -> None:
        with self._lock:
            self._subscribers.discard(q)

    def publish(self, event_name: str, payload: dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait((event_name, payload))
            except queue.Full:
                try:
                    q.get_nowait()
                except queue.Empty:
                    pass
                try:
                    q.put_nowait((event_name, payload))
                except queue.Full:
                    pass

    def set_status(self, state: str, detail: str, *, mode: str | None = None) -> None:
        with self._lock:
            if mode is not None:
                self.status["mode"] = mode
            self.status["state"] = state
            self.status["detail"] = detail
            snapshot = dict(self.status)
        self.publish("status", snapshot)

    def handle_r10_event(
        self,
        event: dict[str, Any],
        *,
        source: str,
        app: TracerApp | None = None,
    ) -> dict[str, Any] | None:
        """Process a decoded R10 event, updating status and broadcasting new shots."""
        if "live_status" in event:
            self.set_status(str(event["live_status"]), str(event.get("detail") or ""))
            return None

        if "state" in event:
            st = str(event["state"])
            detail = (
                "R10 waiting for shot"
                if st == "waiting"
                else "Processing shot..."
                if st == "processing"
                else f"R10 state: {st}"
            )
            self.set_status(st, detail)

        if "shot" not in event:
            return None

        shot_obj = event.get("shot")
        if not isinstance(shot_obj, dict) or not isinstance(shot_obj.get("ball"), dict):
            return None

        shot_id = shot_obj.get("shot_id")
        with self._lock:
            dedup_key = (source, shot_id)
            if shot_id is not None and dedup_key in self._seen_live_shots:
                return None
            if shot_id is not None:
                self._seen_live_shots.add(dedup_key)
            idx = self._live_counter
            self._live_counter += 1

        rec = _normalize_shot_item(event, source=source, source_kind="live", index=idx)
        if rec is None:
            return None

        env = app.default_env if app is not None else Environment()
        traced = trace_record(rec, env)
        if app is not None:
            app.prepend_shot(traced)
        self.publish("shot", traced)
        if app is not None and app.game.is_active:
            game_state = app.game.record_traced_shot(traced)
            if game_state is not None:
                self.publish("game", game_state)
        return traced


class CaptureWatcher:
    """Tail a live .jsonl capture file (or directory) and stream decoded shots to LiveBroker."""

    def __init__(
        self,
        target: Path,
        broker: LiveBroker,
        app: TracerApp,
        *,
        poll_interval_s: float = 0.15,
    ):
        self.target = target
        self.broker = broker
        self.app = app
        self.poll_interval_s = poll_interval_s
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._current_file: Path | None = None
        self._offset = 0
        self._partial = ""
        self._decoder = Decoder()

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2.0)

    def _resolve_target_file(self) -> Path | None:
        if self.target.is_dir():
            files = sorted(self.target.glob("*.jsonl"), key=lambda f: f.stat().st_mtime)
            return files[-1] if files else None
        return self.target if self.target.is_file() else None

    def _switch_file(self, new_file: Path, *, seek_to_end: bool) -> None:
        self._current_file = new_file
        self._decoder = Decoder()
        self._partial = ""
        self._offset = new_file.stat().st_size if seek_to_end else 0
        self.broker.set_status("watching", f"Watching {new_file.name}", mode="watch")

    def poll_once(self, *, initial_seek_to_end: bool = False) -> int:
        """Read any newly appended lines and emit decoded events. Returns emitted shot count."""
        active = self._resolve_target_file()
        if active is None:
            if self._current_file is None:
                self.broker.set_status(
                    "waiting", f"Waiting for {self.target} to appear...", mode="watch"
                )
            return 0

        if self._current_file != active:
            self._switch_file(active, seek_to_end=initial_seek_to_end)
            if initial_seek_to_end:
                return 0

        size = active.stat().st_size
        if size < self._offset:
            # File was truncated or recreated
            self._offset = 0
            self._partial = ""
            self._decoder = Decoder()

        if size == self._offset:
            return 0

        with active.open("r", encoding="utf-8") as fh:
            fh.seek(self._offset)
            chunk = fh.read()
            self._offset = fh.tell()

        data = self._partial + chunk
        lines = data.splitlines(keepends=True)
        self._partial = ""
        emitted = 0

        for line in lines:
            if not line.endswith("\n"):
                self._partial = line
                break
            line_str = line.strip()
            if not line_str:
                continue
            try:
                row = json.loads(line_str)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict):
                continue
            if row.get("kind") == "rx" and row.get("uuid") in p.DATA_CHANNELS:
                try:
                    packet = bytes.fromhex(row["hex"])
                except (KeyError, TypeError, ValueError):
                    continue
                for event, _ in self._decoder.receive(packet):
                    obs = {"t_ms": row.get("t_ms"), **event}
                    if self.broker.handle_r10_event(obs, source=str(active), app=self.app):
                        emitted += 1
        return emitted

    def _run(self) -> None:
        # On first poll, seek to end of already-loaded file so existing shots aren't duplicated
        self.poll_once(initial_seek_to_end=True)
        while not self._stop.wait(self.poll_interval_s):
            try:
                self.poll_once(initial_seek_to_end=False)
            except OSError:
                continue


def discover_known_devices(
    base_dir: Path | None = None,
    *,
    cache_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Surface previously connected R10 devices from captures/*.jsonl and the local device cache."""
    root = (base_dir or Path.cwd()) / "captures"
    seen: dict[str, dict[str, Any]] = {}
    if root.is_dir():
        for file_path in sorted(root.glob("*.jsonl"), reverse=True):
            try:
                with file_path.open("r", encoding="utf-8") as fh:
                    first_line = fh.readline()
                row = json.loads(first_line)
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(row, dict) and row.get("kind") == "start" and row.get("address"):
                addr = str(row["address"])
                if addr not in seen:
                    seen[addr] = {
                        "address": addr,
                        "name": str(row.get("name") or "Approach R10"),
                        "rssi": None,
                        "is_r10": True,
                        "saved": True,
                    }
    # Merge cached devices (used by default when base_dir is None or cache_path is provided)
    resolved_cache = (
        cache_path if cache_path is not None else (KNOWN_DEVICES_PATH if base_dir is None else None)
    )
    if resolved_cache is not None:
        for dev in _load_cached_devices(resolved_cache):
            addr = str(dev["address"])
            if addr not in seen:
                seen[addr] = dev
    return list(seen.values())


class LiveBleRunner:
    """Run ble.connect(--shots) in a background thread and stream events into LiveBroker."""

    def __init__(
        self,
        address: str,
        output: Path,
        broker: LiveBroker,
        app: TracerApp,
        *,
        timeout: float = 8.0,
        cleanup_output: bool = False,
    ):
        self.address = address
        self.output = output
        self.broker = broker
        self.app = app
        self.timeout = timeout
        self.cleanup_output = cleanup_output
        self._loop: asyncio.AbstractEventLoop | None = None
        self._task: asyncio.Task | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    @property
    def is_running(self) -> bool:
        return self._thread.is_alive()

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        if self._loop is not None and self._task is not None and not self._loop.is_closed():
            try:
                self._loop.call_soon_threadsafe(self._task.cancel)
            except RuntimeError:
                pass
        if self._thread.is_alive():
            self._thread.join(timeout=3.0)
        self._cleanup_temp_output()

    def _cleanup_temp_output(self) -> None:
        if self.cleanup_output:
            try:
                self.output.unlink(missing_ok=True)
            except OSError:
                pass

    def _run(self) -> None:
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)

        def on_event(event: dict[str, Any]) -> None:
            self.broker.handle_r10_event(event, source=str(self.output), app=self.app)

        async def runner() -> None:
            try:
                await ble.connect(
                    self.address,
                    self.timeout,
                    self.output,
                    True,
                    None,
                    on_event=on_event,
                )
            except asyncio.CancelledError:
                self.broker.set_status("disconnected", "R10 disconnected", mode="live")
            except Exception as exc:
                msg = str(exc) or type(exc).__name__
                print(f"r10 live BLE error: {msg}", file=sys.stderr)
                self.broker.set_status("error", msg, mode="live")

        self._task = self._loop.create_task(runner())
        try:
            self._loop.run_until_complete(self._task)
        finally:
            self._loop.close()
            self._cleanup_temp_output()


class BleController:
    """Manage on-demand BLE scanning, connecting, and disconnecting from the web UI."""

    def __init__(self, broker: LiveBroker, *, base_dir: Path | None = None):
        self.broker = broker
        self.app: TracerApp | None = None
        self._lock = threading.Lock()
        self._runner: LiveBleRunner | None = None
        self.active_address: str | None = None
        self.active_output: str | None = None
        self.known_devices: list[dict[str, Any]] = discover_known_devices(base_dir)

    def attach_app(self, app: TracerApp) -> None:
        self.app = app

    @property
    def is_active(self) -> bool:
        with self._lock:
            return self._runner is not None and self._runner.is_running

    def state_dict(self) -> dict[str, Any]:
        with self._lock:
            running = self._runner is not None and self._runner.is_running
            addr = self.active_address if running else None
            out = self.active_output if running else None
            devices = list(self.known_devices)
        return {
            "active": running,
            "address": addr,
            "output": out,
            "status": dict(self.broker.status),
            "devices": devices,
        }

    def scan(self, *, timeout: float = 5.0, show_all: bool = False) -> list[dict[str, Any]]:
        found = asyncio.run(ble.discover_devices(seconds=timeout, show_all=show_all))
        with self._lock:
            by_addr = {d["address"]: d for d in self.known_devices}
            for dev in found:
                by_addr[dev["address"]] = {**by_addr.get(dev["address"], {}), **dev}
            merged = list(by_addr.values())
            merged.sort(
                key=lambda d: (
                    not d.get("is_r10", False),
                    d.get("rssi") is None,
                    -(d["rssi"] if d.get("rssi") is not None else -999),
                )
            )
            self.known_devices = merged
        return found

    def connect(
        self,
        address: str | None = None,
        *,
        output: Path | None = None,
        timeout: float = 8.0,
    ) -> dict[str, Any]:
        if self.app is None:
            raise RuntimeError("TracerApp not attached to BleController")

        target = (address or "").strip() or None
        if target is None:
            self.broker.set_status("scanning", "Scanning for Approach R10...", mode="live")
            found = self.scan(timeout=4.5, show_all=False)
            if found:
                target = str(found[0]["address"])
            else:
                with self._lock:
                    saved = [d for d in self.known_devices if d.get("is_r10")]
                if saved:
                    target = str(saved[0]["address"])
                else:
                    self.broker.set_status(
                        "error",
                        "No R10 found. Wake your R10 and close Garmin Golf.",
                        mode="live",
                    )
                    raise ValueError(
                        "No Approach R10 found nearby. Power on your R10 and close Garmin Golf."
                    )

        self.disconnect(quiet=True)

        # Unless the user explicitly passed -o <file>, buffer raw BLE traffic in a temp file
        # that is cleaned up on disconnect while TracerApp persists strictly the last 25 shots.
        if output is not None:
            out_path = output
            cleanup_output = False
            display_output = str(out_path)
        else:
            temp_name = f"r10-live-{default_path().name}"
            out_path = Path(tempfile.gettempdir()) / temp_name
            cleanup_output = True
            display_output = f"last {MAX_RETAINED_SHOTS} shots"

        self.broker.set_status("connecting", f"Connecting to {target[:8]}...", mode="live")
        runner = LiveBleRunner(
            target,
            out_path,
            self.broker,
            self.app,
            timeout=timeout,
            cleanup_output=cleanup_output,
        )
        with self._lock:
            self._runner = runner
            self.active_address = target
            self.active_output = display_output
            if not any(d["address"] == target for d in self.known_devices):
                self.known_devices.insert(
                    0,
                    {"address": target, "name": "Approach R10", "rssi": None, "is_r10": True},
                )
            devices_snapshot = list(self.known_devices)
        _save_cached_devices(devices_snapshot)
        runner.start()
        print(f"Live BLE session: {target} ({display_output})")
        return self.state_dict()

    def disconnect(self, *, quiet: bool = False) -> dict[str, Any]:
        with self._lock:
            runner = self._runner
            self._runner = None
            self.active_address = None
            self.active_output = None
        if runner is not None:
            runner.stop()
        if not quiet:
            self.broker.set_status("disconnected", "R10 disconnected", mode="offline")
        return self.state_dict()


class TracerApp:
    """In-process API and static asset router for the Shot Tracer web app."""

    def __init__(
        self,
        shots: list[dict[str, Any]],
        env: Environment | None = None,
        broker: LiveBroker | None = None,
        ble_controller: BleController | None = None,
        game_manager: LadderManager | None = None,
        *,
        max_shots: int = MAX_RETAINED_SHOTS,
        recent_shots_path: Path | None = None,
    ):
        self._lock = threading.Lock()
        self.max_shots = max(1, int(max_shots))
        self.recent_shots_path = recent_shots_path
        self.default_env = env or Environment()
        self.broker = broker or LiveBroker()
        self.ble = ble_controller or BleController(self.broker)
        self.ble.attach_app(self)
        self.game = game_manager or LadderManager()
        self.initial_traced = [
            trace_record(rec, self.default_env) for rec in shots[: self.max_shots]
        ]
        self._shot_seq = len(self.initial_traced)
        self.preset_traced = [trace_record(rec, self.default_env) for rec in PRESET_SHOTS]

    def prepend_shot(self, traced: dict[str, Any]) -> None:
        with self._lock:
            self.initial_traced.insert(0, traced)
            if len(self.initial_traced) > self.max_shots:
                del self.initial_traced[self.max_shots :]
            self._shot_seq += 1
            snapshot = list(self.initial_traced)
        if self.recent_shots_path is not None:
            save_recent_shots(self.recent_shots_path, snapshot, max_shots=self.max_shots)

    def handle_get(self, path: str) -> tuple[int, str, bytes]:
        if path == "/api/shots":
            with self._lock:
                shots_copy = list(self.initial_traced)
            payload = {
                "shots": shots_copy,
                "presets": self.preset_traced,
                "live": dict(self.broker.status),
                "ble": self.ble.state_dict(),
                "game": self.game.state_dict(),
                "constants": {
                    "yards_per_meter": YARDS_PER_METER,
                    "mph_per_mps": MPH_PER_MPS,
                },
            }
            return HTTPStatus.OK, "application/json; charset=utf-8", json.dumps(payload).encode()

        if path == "/api/ble/state":
            return (
                HTTPStatus.OK,
                "application/json; charset=utf-8",
                json.dumps(self.ble.state_dict()).encode(),
            )

        if path == "/api/game/state":
            return (
                HTTPStatus.OK,
                "application/json; charset=utf-8",
                json.dumps(self.game.state_dict()).encode(),
            )

        if path == "/api/health":
            with self._lock:
                count = len(self.initial_traced)
                shot_seq = self._shot_seq
                latest_id = self.initial_traced[0]["id"] if self.initial_traced else None
            payload = {
                "ok": True,
                "shot_count": count,
                "shot_seq": shot_seq,
                "latest_shot_id": latest_id,
                "max_shots": self.max_shots,
                "live": dict(self.broker.status),
                "game_active": self.game.is_active,
                "game_shots": self.game.shot_count,
            }
            return HTTPStatus.OK, "application/json; charset=utf-8", json.dumps(payload).encode()

        if path in ("/", "/index.html"):
            target = WEB_DIR / "index.html"
            return HTTPStatus.OK, "text/html; charset=utf-8", target.read_bytes()

        rel = path.lstrip("/")
        candidate = (WEB_DIR / rel).resolve()
        if candidate.parent == WEB_DIR.resolve() and candidate.is_file():
            ctype, _ = mimetypes.guess_type(str(candidate))
            return (
                HTTPStatus.OK,
                f"{ctype or 'application/octet-stream'}; charset=utf-8",
                candidate.read_bytes(),
            )
        return HTTPStatus.NOT_FOUND, "application/json; charset=utf-8", b'{"error":"not found"}'

    def handle_post(self, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if path == "/api/simulate":
            shot = body.get("shot")
            if not isinstance(shot, dict):
                return HTTPStatus.BAD_REQUEST, {"error": "expected shot object"}
            sim_env = environment_from_dict(body.get("environment"))
            result = simulate_shot(shot, sim_env)
            return HTTPStatus.OK, {"flight": result.to_dict()}

        if path == "/api/parse":
            filename = str(body.get("filename") or "upload.json")
            content = body.get("content")
            if not isinstance(content, str):
                return HTTPStatus.BAD_REQUEST, {"error": "expected file content string"}
            sim_env = environment_from_dict(body.get("environment"))
            try:
                parsed_shots = parse_uploaded_text(filename, content)
            except ValueError as exc:
                return HTTPStatus.BAD_REQUEST, {"error": str(exc)}
            traced = [trace_record(rec, sim_env) for rec in parsed_shots]
            return HTTPStatus.OK, {"shots": traced}

        if path == "/api/ble/scan":
            timeout = float(body.get("timeout", 4.5))
            show_all = bool(body.get("show_all", False))
            try:
                found = self.ble.scan(timeout=max(1.0, min(15.0, timeout)), show_all=show_all)
            except Exception as exc:
                return HTTPStatus.BAD_REQUEST, {"error": str(exc) or type(exc).__name__}
            return HTTPStatus.OK, {"devices": found, "ble": self.ble.state_dict()}

        if path == "/api/ble/connect":
            address = body.get("address")
            timeout = float(body.get("timeout", 8.0))
            try:
                ble_state = self.ble.connect(
                    str(address) if address else None,
                    timeout=max(2.0, min(20.0, timeout)),
                )
            except Exception as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": str(exc) or type(exc).__name__,
                    "ble": self.ble.state_dict(),
                }
            return HTTPStatus.OK, {"ok": True, "ble": ble_state}

        if path == "/api/ble/disconnect":
            ble_state = self.ble.disconnect()
            return HTTPStatus.OK, {"ok": True, "ble": ble_state}

        if path == "/api/game/start":
            try:
                state = self.game.start(body)
            except (TypeError, ValueError) as exc:
                return HTTPStatus.BAD_REQUEST, {"error": str(exc)}
            self.broker.publish("game", state)
            return HTTPStatus.OK, state

        if path == "/api/game/shot":
            flight = body.get("flight")
            metrics = flight.get("metrics") if isinstance(flight, dict) else None
            source = metrics if isinstance(metrics, dict) else body
            if "carry_yd" not in source:
                return (
                    HTTPStatus.BAD_REQUEST,
                    {"error": "expected carry_yd or flight.metrics.carry_yd"},
                )
            try:
                carry_yd = float(source["carry_yd"])
                total_yd = float(source.get("total_yd", carry_yd))
                offline_yd = float(source.get("offline_yd", 0.0))
            except (TypeError, ValueError) as exc:
                return HTTPStatus.BAD_REQUEST, {"error": f"invalid shot metrics: {exc}"}
            if not all(math.isfinite(v) for v in (carry_yd, total_yd, offline_yd)):
                return HTTPStatus.BAD_REQUEST, {"error": "shot metrics must be finite numbers"}

            shot_obj = body.get("shot") if isinstance(body.get("shot"), dict) else {}
            shot_id = body.get("shot_id")
            if shot_id is None:
                shot_id = body.get("id")
            if shot_id is None:
                shot_id = shot_obj.get("shot_id")
            label = str(
                body.get("label") or (f"Shot #{shot_id}" if shot_id is not None else "Manual Shot")
            )
            state = self.game.record_shot(
                shot_id=shot_id,
                label=label,
                carry_yd=carry_yd,
                total_yd=total_yd,
                offline_yd=offline_yd,
            )
            if state is None:
                return (
                    HTTPStatus.BAD_REQUEST,
                    {"error": "no active ladder game", "game": self.game.state_dict()},
                )
            self.broker.publish("game", state)
            return HTTPStatus.OK, state

        if path == "/api/game/skip":
            state = self.game.skip_rung()
            self.broker.publish("game", state)
            return HTTPStatus.OK, state

        if path == "/api/game/end":
            state = self.game.end()
            self.broker.publish("game", state)
            return HTTPStatus.OK, state

        return HTTPStatus.NOT_FOUND, {"error": "not found"}


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that suppresses noisy client-disconnect socket tracebacks."""

    allow_reuse_address = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        _, exc, _ = sys.exc_info()
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ssl.SSLError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def create_server(
    shots: list[dict[str, Any]],
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    env: Environment | None = None,
    app: TracerApp | None = None,
    stop_event: threading.Event | None = None,
    ssl_cert: Path | None = None,
    ssl_key: Path | None = None,
) -> ThreadingHTTPServer:
    """Create a ThreadingHTTPServer serving the interactive Shot Tracer web app."""
    tracer_app = app or TracerApp(shots, env=env)
    shutdown_flag = stop_event or threading.Event()

    class TracerHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_bytes(self, status: int, content_type: str, body: bytes) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
            self._send_bytes(
                status,
                "application/json; charset=utf-8",
                json.dumps(payload).encode("utf-8"),
            )

        def _serve_sse(self) -> None:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            q = tracer_app.broker.subscribe()
            try:
                # Immediately push current status and game state
                init_msg = f"event: status\ndata: {json.dumps(tracer_app.broker.status)}\n\n"
                self.wfile.write(init_msg.encode("utf-8"))
                game_msg = f"event: game\ndata: {json.dumps(tracer_app.game.state_dict())}\n\n"
                self.wfile.write(game_msg.encode("utf-8"))
                self.wfile.flush()

                while not shutdown_flag.is_set():
                    try:
                        event_name, payload = q.get(timeout=1.0)
                        msg = f"event: {event_name}\ndata: {json.dumps(payload)}\n\n"
                        self.wfile.write(msg.encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return
            finally:
                tracer_app.broker.unsubscribe(q)

        def do_GET(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path == "/api/stream":
                self._serve_sse()
                return
            status, ctype, data = tracer_app.handle_get(path)
            self._send_bytes(status, ctype, data)

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            if length > 20 * 1024 * 1024:
                self._send_json({"error": "payload too large"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                self._send_json({"error": f"invalid JSON: {exc}"}, HTTPStatus.BAD_REQUEST)
                return
            if not isinstance(body, dict):
                self._send_json({"error": "expected JSON object"}, HTTPStatus.BAD_REQUEST)
                return
            status, payload = tracer_app.handle_post(urlparse(self.path).path, body)
            self._send_json(payload, status)

    server = QuietThreadingHTTPServer((host, port), TracerHandler)
    if ssl_cert is not None and ssl_key is not None:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(ssl_cert), keyfile=str(ssl_key))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
    return server


def serve_tracer(
    shots: list[dict[str, Any]],
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    open_browser: bool = False,
    watch: Path | None = None,
    live_address: str | None = None,
    live_output: Path | None = None,
    ble_timeout: float = 8.0,
    https: bool = False,
    ssl_cert: Path | None = None,
    ssl_key: Path | None = None,
) -> None:
    """Start the Shot Tracer HTTP(S) server (optionally with --watch or --live BLE streaming)."""
    if live_address:
        broker = LiveBroker(mode="live", detail=f"Connecting to {live_address}...")
    elif watch:
        broker = LiveBroker(mode="watch", detail=f"Watching {watch}")
    else:
        broker = LiveBroker(mode="offline", detail="Offline replay mode")

    lan_ip = ar.get_lan_ip()
    if https and (ssl_cert is None or ssl_key is None):
        cert_dir = Path.home() / ".cache" / "r10-lab" / "tls"
        ssl_cert, ssl_key = ar.ensure_self_signed_cert(cert_dir, lan_ip=lan_ip)

    recent_path = Path("captures") / RECENT_SHOTS_FILENAME
    app = TracerApp(shots, broker=broker, recent_shots_path=recent_path)
    stop_event = threading.Event()
    server = create_server(
        shots,
        host=host,
        port=port,
        app=app,
        stop_event=stop_event,
        ssl_cert=ssl_cert,
        ssl_key=ssl_key,
    )
    actual_host, actual_port = server.server_address
    scheme = "https" if (ssl_cert is not None and ssl_key is not None) else "http"
    local_host = "127.0.0.1" if actual_host in ("0.0.0.0", "") else actual_host
    url = f"{scheme}://{local_host}:{actual_port}"

    watcher: CaptureWatcher | None = None

    if watch is not None:
        watcher = CaptureWatcher(watch, broker, app)
        watcher.start()
        print(f"Watching live capture: {watch}")

    if live_address is not None:
        app.ble.connect(live_address, output=live_output, timeout=ble_timeout)

    print(
        f"R10 Shot Tracer running at {url} "
        f"({len(app.initial_traced)} recent shot(s) loaded, max {app.max_shots})"
    )
    if actual_host in ("0.0.0.0", "") and lan_ip:
        print(f"Phone / LAN AR URL: {scheme}://{lan_ip}:{actual_port}")
        if scheme == "https":
            print(
                "  (Accept the local self-signed certificate warning once on your phone to enable camera access.)"
            )
    print("Press Ctrl-C to stop.")
    if open_browser:
        threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    finally:
        stop_event.set()
        if watcher is not None:
            watcher.stop()
        app.ble.disconnect(quiet=True)
        server.server_close()
