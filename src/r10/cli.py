import argparse
import asyncio
import json
import math
import sys
from pathlib import Path

from bleak.exc import BleakError

from . import ble
from .capture import default_path, replay
from .tracer import (
    discover_default_shots,
    format_summary_table,
    load_shots_from_paths,
    serve_tracer,
    trace_record,
)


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

    trace = commands.add_parser(
        "trace", help="simulate ball flight and launch the interactive shot tracer"
    )
    trace.add_argument(
        "files",
        nargs="*",
        type=Path,
        help="capture .jsonl, .shot.json, or directory paths (default: captures/ and examples/)",
    )
    trace.add_argument("--host", default="127.0.0.1", help="bind host (default 127.0.0.1)")
    trace.add_argument("--port", type=int, default=8765, help="bind port (default 8765)")
    trace.add_argument(
        "--open", action="store_true", help="open the tracer in your default browser"
    )
    trace.add_argument(
        "--watch",
        type=Path,
        metavar="PATH",
        help="tail a live .jsonl capture file or directory and auto-play new shots",
    )
    trace.add_argument(
        "--live",
        metavar="ADDRESS",
        help="connect directly to an R10 over BLE (--shots) and stream live shots",
    )
    trace.add_argument(
        "-o",
        "--output",
        type=Path,
        help="capture output file for --live (default captures/<UTC>.jsonl)",
    )
    trace.add_argument(
        "--timeout",
        type=seconds,
        default=8,
        help="BLE discovery timeout seconds for --live (default 8)",
    )
    trace.add_argument(
        "--https",
        action="store_true",
        help="serve over HTTPS with a local self-signed cert (needed for phone camera over Wi-Fi)",
    )
    trace.add_argument(
        "--ar",
        action="store_true",
        help="shorthand for --https --host 0.0.0.0 to open the CV AR camera tracer on your phone",
    )
    trace.add_argument("--cert", type=Path, help="custom TLS certificate PEM path")
    trace.add_argument("--key", type=Path, help="custom TLS private key PEM path")
    trace_mode = trace.add_mutually_exclusive_group()
    trace_mode.add_argument(
        "--summary", action="store_true", help="print a flight metrics table and exit"
    )
    trace_mode.add_argument(
        "--json", action="store_true", help="print full traced trajectories as JSON and exit"
    )

    args = parser.parse_args(argv)
    try:
        if args.command == "replay":
            for event in replay(args.file, raw=args.raw, frames=args.frames):
                if not args.shots_only or "shot" in event:
                    print(json.dumps(event))
        elif args.command == "trace":
            if args.watch and args.live:
                raise ValueError("--watch and --live cannot be combined")
            if args.files:
                shots = load_shots_from_paths(args.files)
            else:
                should_compact = not (args.summary or args.json or args.watch)
                shots = discover_default_shots(compact=should_compact)
            if args.summary:
                print(format_summary_table([trace_record(s) for s in shots]))
            elif args.json:
                print(json.dumps([trace_record(s) for s in shots], indent=2))
            else:
                host = "0.0.0.0" if args.ar and args.host == "127.0.0.1" else args.host
                use_https = bool(args.https or args.ar or (args.cert and args.key))
                serve_tracer(
                    shots,
                    host=host,
                    port=args.port,
                    open_browser=args.open,
                    watch=args.watch,
                    live_address=args.live,
                    live_output=args.output,
                    ble_timeout=args.timeout,
                    https=use_https,
                    ssl_cert=args.cert,
                    ssl_key=args.key,
                )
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
