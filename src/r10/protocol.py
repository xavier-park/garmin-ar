"""R10 transport framing and partial protobuf interpretation, independent of BLE."""

from collections.abc import Iterator
from struct import Struct, pack

from cobs import cobs
from google.protobuf.json_format import MessageToDict
from google.protobuf.message import DecodeError

from .messages_pb2 import Envelope

SERVICE = "6a4e2800-667b-11e3-949a-0800200c9a66"
NOTIFY = "6a4e2812-667b-11e3-949a-0800200c9a66"
DATA_CHANNELS = {NOTIFY, "6a4e2810-667b-11e3-949a-0800200c9a66"}
WRITE = "6a4e2822-667b-11e3-949a-0800200c9a66"
HELLO = bytes.fromhex("00 00 00 00 00 00 00 00 00 00 01 00 00")
REPLY = bytes.fromhex("01 00 00 00 00 00 00 00 00 01 00 00")
REQUEST, RESPONSE, ACK = 5043, 5044, 5000
DEVICE_INFO, CONFIGURATION = 5024, 5050
INFO_HEADER = Struct("<HH4xHH")  # skip the private unit ID
HEADER = Struct("<HHIII")  # opcode, request ID, fragment offset, total length, chunk length
STATES = ("standby", "interference_test", "waiting", "recording", "processing", "error")


def crc16(data: bytes) -> int:
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0xA001 if crc & 1 else 0)
    return crc


def chunks(session: int, payload: bytes) -> Iterator[bytes]:
    body = pack("<H", len(payload) + 4) + payload
    stream = b"\0" + cobs.encode(body + pack("<H", crc16(body))) + b"\0"
    for start in range(0, len(stream), 19):
        yield bytes([session]) + stream[start : start + 19]


def unframe(encoded: bytes) -> bytes:
    try:
        frame = cobs.decode(encoded)
    except cobs.DecodeError as exc:
        raise ValueError(f"bad COBS: {exc}") from exc
    if len(frame) < 6 or int.from_bytes(frame[:2], "little") != len(frame):
        raise ValueError("bad frame length")
    if crc16(frame[:-2]) != int.from_bytes(frame[-2:], "little"):
        raise ValueError("bad CRC")
    return frame[2:-2]


class Stream:
    """One direction of one session. Delimiters may land anywhere in a BLE chunk."""

    def __init__(self):
        self.pending = b""

    def feed(self, body: bytes) -> Iterator[bytes]:
        *frames, self.pending = (self.pending + body).split(b"\0")
        yield from filter(None, frames)
        if len(self.pending) > 66000:  # u16 length plus COBS overhead
            self.pending = b""
            raise ValueError("unterminated frame exceeds size limit")


def describe(payload: bytes) -> dict:
    opcode = int.from_bytes(payload[:2], "little")
    result = {"opcode": opcode}
    if opcode == DEVICE_INFO and len(payload) >= 2 + INFO_HEADER.size:
        version, product, software, limit = INFO_HEADER.unpack_from(payload, 2)
        result["device"] = {
            "protocol": version,
            "product": product,
            "software_version_raw": software,
            "max_packet_bytes": limit,
        }
    if opcode not in (REQUEST, RESPONSE):
        return result
    if len(payload) < HEADER.size:
        raise ValueError("short protobuf header")
    _, counter, offset, total, size = HEADER.unpack_from(payload)
    data = payload[HEADER.size :]
    if offset or size != len(data) or total != size:
        raise ValueError("fragmented protobuf or inconsistent lengths")
    result["counter"] = counter
    try:
        message = Envelope.FromString(data)
    except DecodeError as exc:
        raise ValueError("invalid protobuf") from exc
    details = message.events.notification.details
    if message.monitor.wake_reply.HasField("outcome"):
        outcome = message.monitor.wake_reply.outcome
        result["wake"] = {0: "woken", 1: "already_active", 2: "failed"}.get(outcome, outcome)
    if message.events.HasField("subscribe_reply"):
        result["subscriptions"] = [
            {
                "topic": item.alert.type,
                "outcome": {0: "accepted", 1: "rejected"}.get(item.outcome, item.outcome),
            }
            for item in message.events.subscribe_reply.results
            if item.HasField("outcome") and item.alert.HasField("type")
        ]
    state = details.state if details.HasField("state") else message.monitor.status_reply.state
    if state.HasField("code"):
        code = state.code
        result["state"] = STATES[code] if code < len(STATES) else code
    if details.shot.ListFields():
        result["shot"] = MessageToDict(details.shot, preserving_proto_field_name=True)
    return result


def startup() -> list[tuple[str, bytes]]:
    """Probe the session without changing environment, tee distance or calibration."""
    wake, capabilities, status, subscribe = (Envelope() for _ in range(4))
    wake.monitor.wake.SetInParent()
    capabilities.events.capabilities.SetInParent()
    status.monitor.status.SetInParent()
    for code in (0, 1, 8):
        subscribe.events.subscribe.alerts.add(type=code)
    return [
        ("wake", wake.SerializeToString()),
        ("capabilities", capabilities.SerializeToString()),
        ("status", status.SerializeToString()),
        ("subscribe", subscribe.SerializeToString()),
    ]


def request(counter: int, data: bytes) -> bytes:
    return HEADER.pack(REQUEST, counter, 0, len(data), len(data)) + data


def acknowledge(payload: bytes) -> bytes:
    header = pack("<H", ACK) + payload[:2] + b"\0"
    if int.from_bytes(payload[:2], "little") in (DEVICE_INFO, CONFIGURATION):
        return header
    return header + payload[2:4] + bytes(7)
