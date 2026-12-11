"""Feed the same notification stream to the live client and offline replay."""

from collections.abc import Iterator
from dataclasses import dataclass, field

from . import protocol as p


@dataclass
class Decoder:
    streams: dict[int, p.Stream] = field(default_factory=dict)

    def receive(self, packet: bytes) -> Iterator[tuple[dict, bytes]]:
        """Yield a printable observation and its CRC-verified payload, if any."""
        if not packet:
            yield {"error": "empty packet"}, b""
            return
        channel, body = packet[0], packet[1:]
        if body.startswith(p.REPLY) and len(body) > len(p.REPLY):
            self.streams.clear()
            yield {"session": body[len(p.REPLY)]}, b""
            return
        if not channel:
            yield {"control_bytes": len(body)}, b""
            return
        stream = self.streams.setdefault(channel, p.Stream())
        try:
            for encoded in stream.feed(body):
                try:
                    payload = p.unframe(encoded)
                except ValueError as exc:
                    yield {"error": str(exc)}, b""
                    continue
                try:
                    yield p.describe(payload), payload
                except ValueError as exc:
                    yield {"error": str(exc)}, payload
        except ValueError as exc:
            yield {"error": str(exc)}, b""

    def unfinished(self):
        for channel, stream in self.streams.items():
            if stream.pending:
                yield {
                    "error": "incomplete frame",
                    "channel": channel,
                    "bytes": len(stream.pending),
                }


class ShotSession:
    """One pending request at a time. Never send commands during replay."""

    def __init__(self):
        self.session = None
        self.requests = p.startup()
        self.counter = 0

    @property
    def waiting_for(self):
        if self.session is None:
            return "handshake"
        if self.counter < len(self.requests):
            return self.requests[self.counter][0]
        return None

    def advance(self, packet: bytes, event: dict, payload: bytes) -> Iterator[bytes]:
        if self.session is None:
            if not event.get("session"):
                return
            self.session = event["session"]
            yield b"\0"
        else:
            if packet[0] != self.session or len(payload) < 2:
                return
            opcode = int.from_bytes(payload[:2], "little")
            if opcode in (p.DEVICE_INFO, p.CONFIGURATION):
                yield from p.chunks(self.session, p.acknowledge(payload))
                return
            if opcode not in (p.REQUEST, p.RESPONSE) or len(payload) < 6:
                return
            yield from p.chunks(self.session, p.acknowledge(payload))
            if (
                opcode == p.REQUEST
                and self.waiting_for is None
                and "error" not in event
                and event.get("state") == "standby"
            ):
                _, wake_data = self.requests[0]
                yield from p.chunks(self.session, p.request(self.counter, wake_data))
                self.counter += 1
                return
            counter = int.from_bytes(payload[2:4], "little")
            if (
                opcode != p.RESPONSE
                or counter != self.counter
                or "error" in event
                or not self.waiting_for
            ):
                return
            self.counter += 1
        if self.waiting_for:
            _, data = self.requests[self.counter]
            yield from p.chunks(self.session, p.request(self.counter, data))
