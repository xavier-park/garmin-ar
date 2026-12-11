"""Line-buffered raw captures. Decoding never modifies the recording."""

import json
import time
from datetime import UTC, datetime
from pathlib import Path

from . import protocol as p
from .session import Decoder


class Recorder:
    def __init__(self, file):
        self.file = file
        self.start = time.monotonic_ns()

    def log(self, kind: str, **fields):
        ms = (time.monotonic_ns() - self.start) / 1_000_000
        row = {"t_ms": ms, "kind": kind, **fields}
        print(json.dumps(row, separators=(",", ":")), file=self.file, flush=True)
        return ms


def default_path() -> Path:
    return Path("captures") / datetime.now(UTC).strftime("%Y%m%dT%H%M%S.%fZ.jsonl")


def replay(path: Path, raw: bool = False, frames: bool = False):
    decoder = Decoder()
    with path.open(encoding="utf-8") as file:
        for num, line in enumerate(file, 1):
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or not isinstance(row.get("kind"), str):
                    raise ValueError("expected an event object with kind")
                if raw:
                    yield row
                elif row["kind"] == "rx" and row["uuid"] in p.DATA_CHANNELS:
                    packet = bytes.fromhex(row["hex"])
                    for event, payload in decoder.receive(packet):
                        if frames and payload:
                            event["payload_hex"] = payload.hex()
                        yield {"t_ms": row["t_ms"], **event}
            except (ValueError, KeyError, TypeError) as exc:
                raise ValueError(f"{path} line {num}: {exc}") from exc
    if not raw:
        yield from decoder.unfinished()
