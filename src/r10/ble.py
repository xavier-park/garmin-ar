"""Bleak device discovery and recording. Only --shots enables application writes."""

import asyncio
import json
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from bleak import BleakClient, BleakScanner

from . import protocol as p
from .capture import Recorder
from .session import Decoder, ShotSession


async def discover_devices(seconds: float = 5.0, show_all: bool = False) -> list[dict]:
    """Discover nearby Approach R10 candidates (or all BLE devices when show_all=True)."""
    devices = await BleakScanner.discover(timeout=seconds, return_adv=True)
    results: list[dict] = []
    for device, adv in devices.values():
        name = adv.local_name or device.name or ""
        product = adv.manufacturer_data.get(135, b"")[:2]
        is_r10 = (
            "r10" in name.lower() or name.lower().startswith("approach") or product == b"\x26\x0e"
        )
        if show_all or is_r10:
            results.append(
                {
                    "address": device.address,
                    "name": name or "(unnamed)",
                    "rssi": adv.rssi,
                    "is_r10": is_r10,
                }
            )
    results.sort(key=lambda d: (not d["is_r10"], -(d["rssi"] if d["rssi"] is not None else -999)))
    return results


async def scan(seconds: float, show_all: bool):
    found = await discover_devices(seconds=seconds, show_all=show_all)
    for dev in found:
        print(f"{dev['address']}  {dev['rssi']:4} dBm  {dev['name']}")
    if not found:
        print("No matching devices found. Check Bluetooth and try r10 scan --all.", file=sys.stderr)


def inventory(client):
    return [
        {"service": s.uuid, "uuid": c.uuid, "handle": c.handle, "properties": c.properties}
        for s in client.services
        for c in s.characteristics
    ]


async def connect(
    address: str,
    seconds: float,
    output: Path | None,
    shots: bool,
    duration: float | None,
    notify: str | None = None,
    on_event: Callable[[dict], None] | None = None,
):
    if on_event is not None:
        on_event({"live_status": "scanning", "detail": f"Looking for {address}..."})
    device = await BleakScanner.find_device_by_address(address, timeout=seconds)
    if device is None:
        raise ValueError("Device did not advertise. Disconnect other clients and run r10 scan.")
    if on_event is not None:
        on_event({"live_status": "connecting", "detail": f"Connecting to {device.name or address}"})
    queue = asyncio.Queue()
    async with BleakClient(
        device, disconnected_callback=lambda _: queue.put_nowait(None)
    ) as client:
        services = inventory(client)
        if output is None:
            print(json.dumps(services, indent=2))
            return
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("x", encoding="utf-8") as file:
            recorder = Recorder(file)
            print(f"Recording to {output}", file=sys.stderr)
            recorder.log(
                "start",
                version=1,
                utc=datetime.now(UTC).isoformat(),
                shots=shots,
                notify=notify or p.NOTIFY,
                address=device.address,
                name=device.name,
                gatt=services,
            )
            timer = asyncio.timeout(duration)
            try:
                async with timer:
                    await listen(client, queue, recorder, shots, notify, on_event=on_event)
            except TimeoutError as exc:
                if not timer.expired():
                    recorder.log("end", reason="Bluetooth timeout")
                    raise RuntimeError("Bluetooth operation timed out.") from exc
                recorder.log("end", reason="duration")
            except asyncio.CancelledError:
                recorder.log("end", reason="cancelled")
                raise
            except Exception as exc:
                recorder.log("end", reason=str(exc))
                raise


async def listen(client, queue, recorder, shots, notify, on_event=None):
    decoder = Decoder()
    session = ShotSession() if shots else None
    service = client.services.get_service(p.SERVICE)
    notifier = client.services.get_characteristic(notify or p.NOTIFY)
    if notifier is None:
        raise ValueError("Notifier missing. Check the saved GATT inventory.")
    writer = service.get_characteristic(p.WRITE) if service else None
    if shots and (
        writer is None or not {"write", "write-without-response"}.intersection(writer.properties)
    ):
        raise ValueError("R10 writer missing or not writable.")

    def receive(sender, data):
        packet = bytes(data)
        try:
            ms = recorder.log("rx", uuid=sender.uuid, hex=packet.hex())
        except OSError as exc:
            queue.put_nowait(exc)
        else:
            queue.put_nowait((ms, sender.uuid, packet))

    async def write(packet):
        recorder.log("tx", uuid=writer.uuid, hex=packet.hex())
        await client.write_gatt_char(writer, packet, response="write" in writer.properties)

    await client.start_notify(notifier, receive)
    print(f"Listening on {notifier.uuid}. Press Ctrl-C to finish.", file=sys.stderr)
    loop = asyncio.get_running_loop()
    deadline = None
    if session:
        if on_event is not None:
            on_event({"live_status": "handshake", "detail": "Starting R10 shot session..."})
        await write(p.HELLO)
        deadline = loop.time() + 10
    while True:
        try:
            async with asyncio.timeout_at(deadline):
                item = await queue.get()
        except TimeoutError as exc:
            raise RuntimeError(f"No reply to {session.waiting_for}. Raw capture saved.") from exc
        if item is None:
            raise ConnectionError("R10 disconnected. Raw capture saved.")
        if isinstance(item, OSError):
            raise item
        ms, uuid, packet = item
        if uuid not in p.DATA_CHANNELS:
            print(json.dumps({"t_ms": ms, "uuid": uuid, "hex": packet.hex()}), flush=True)
            continue
        for event, payload in decoder.receive(packet):
            row = {"t_ms": ms, **event}
            print(json.dumps(row), flush=True)
            if on_event is not None:
                on_event(row)
            if session:
                before = session.waiting_for
                for chunk in session.advance(packet, event, payload):
                    await write(chunk)
                if session.waiting_for != before:
                    deadline = loop.time() + 10 if session.waiting_for else None
                    if not deadline:
                        print(
                            "Startup replies received. Watching for shot events.", file=sys.stderr
                        )
                        if on_event is not None:
                            on_event(
                                {
                                    "live_status": "ready",
                                    "detail": "R10 ready — waiting for shot",
                                }
                            )
