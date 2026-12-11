import argparse
import asyncio
import json
import math
import sys
from pathlib import Path

from bleak.exc import BleakError

from . import ble
from .capture import default_path, replay


def seconds(value: str) -> float:
    value = float(value)
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError("expected a positive number of seconds")
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(description="Explore Garmin Approach R10 BLE data.")
    commands = parser.add_subparsers(dest="command", required=True)
    scan = commands.add_parser("scan", help="list nearby R10 candidates")
    scan.add_argument("--all", action="store_true", help="include unnamed and unrelated devices")
    inspect = commands.add_parser(
        "inspect", help="print GATT services and characteristic properties"
    )
    capture = commands.add_parser("capture", help="record R10 notifications to a new JSONL file")
    for cmd in (scan, inspect, capture):
        cmd.add_argument("--timeout", type=seconds, default=8, help="discovery seconds (default 8)")
    for cmd in (inspect, capture):
        cmd.add_argument("address", help="device identifier from scan (UUID on macOS)")
    live = capture.add_mutually_exclusive_group()
    live.add_argument("--notify", metavar="UUID", help="passively record another characteristic")
    live.add_argument(
        "--shots",
        action="store_true",
        help="send experimental handshake, wake, queries, subscription and ACKs",
    )
    capture.add_argument("--duration", type=seconds, help="stop after N seconds (default Ctrl-C)")
    capture.add_argument(
        "-o", "--output", type=Path, help="new file (default captures/<UTC>.jsonl)"
    )
    offline = commands.add_parser("replay", help="decode a file offline as JSON lines")
    offline.add_argument("file", type=Path)
    mode = offline.add_mutually_exclusive_group()
    mode.add_argument("--raw", action="store_true", help="show original records including TX")
    mode.add_argument("--frames", action="store_true", help="include reassembled GFDI payload hex")
    mode.add_argument("--shots-only", action="store_true", help="show only decoded shot events")
    args = parser.parse_args(argv)
    try:
        if args.command == "replay":
            for event in replay(args.file, raw=args.raw, frames=args.frames):
                if not args.shots_only or "shot" in event:
                    print(json.dumps(event))
        elif args.command == "scan":
            asyncio.run(ble.scan(args.timeout, args.all))
        elif args.command == "inspect":
            asyncio.run(ble.connect(args.address, args.timeout, None, False, None))
        else:
            asyncio.run(
                ble.connect(
                    args.address,
                    args.timeout,
                    args.output or default_path(),
                    args.shots,
                    args.duration,
                    args.notify,
                )
            )
    except KeyboardInterrupt:
        return 130
    except (BleakError, OSError, ValueError, RuntimeError) as exc:
        print(f"r10: {exc or type(exc).__name__}", file=sys.stderr)
        return 1
    return 0
