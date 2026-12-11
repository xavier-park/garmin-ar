import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from r10 import ble
from r10 import protocol as p
from r10.capture import replay
from r10.cli import main
from r10.session import Decoder


@pytest.fixture
def client(monkeypatch):
    device = SimpleNamespace(address="test", name="Approach R10")
    monkeypatch.setattr(ble.BleakScanner, "find_device_by_address", AsyncMock(return_value=device))
    client = MagicMock()
    client.__aenter__.return_value = client
    client.start_notify = AsyncMock()
    client.write_gatt_char = AsyncMock()
    client.notifier = SimpleNamespace(uuid=p.NOTIFY, properties=["notify"], handle=1)
    writer = SimpleNamespace(uuid=p.WRITE, properties=["write"], handle=2)
    service = SimpleNamespace(
        uuid=p.SERVICE,
        characteristics=[client.notifier, writer],
        get_characteristic=lambda uuid: writer if uuid == p.WRITE else None,
    )
    client.services.__iter__.return_value = [service]
    client.services.get_service.return_value = service
    client.services.get_characteristic.return_value = client.notifier

    def connect(device, disconnected_callback):
        client.drop = lambda: disconnected_callback(client)
        return client

    monkeypatch.setattr(ble, "BleakClient", connect)
    return client


def test_passive_disconnect_and_no_overwrite(client, tmp_path):
    path = tmp_path / "session.jsonl"

    def subscribe(sender, receive):
        receive(sender, bytearray.fromhex("010012"))
        client.drop()

    client.start_notify.side_effect = subscribe
    args = ["capture", "test", "-o", str(path)]
    assert main(args) == 1
    client.write_gatt_char.assert_not_awaited()
    rows = list(replay(path, raw=True))
    assert rows[1]["hex"] == "010012"
    assert "disconnected" in rows[-1]["reason"]
    assert main(args) == 1
    assert list(replay(path, raw=True)) == rows
    assert client.__aexit__.await_count == 2


def test_duration(client, tmp_path):
    path = tmp_path / "timed.jsonl"
    assert main(["capture", "test", "-o", str(path), "--duration", "0.01"]) == 0
    assert list(replay(path, raw=True))[-1]["reason"] == "duration"


def test_ble_timeout_is_not_a_successful_capture(client, tmp_path):
    client.start_notify.side_effect = TimeoutError
    assert main(["capture", "test", "-o", str(tmp_path / "failed.jsonl")]) == 1


def test_active_exchange_and_replay(client, tmp_path, capsys):
    path = tmp_path / "session.jsonl"
    outgoing = Decoder()
    requests = []

    def respond(writer, data, response):
        assert writer.uuid == p.WRITE and response
        receive = client.start_notify.await_args.args[1]
        if data == p.HELLO:
            receive(client.notifier, b"\0" + p.REPLY + b"\x03")
        elif data != b"\0":
            for event, payload in outgoing.receive(data):
                if event["opcode"] == p.REQUEST:
                    requests.append(payload[16:])
                    reply = p.HEADER.pack(p.RESPONSE, event["counter"], 0, 0, 0)
                    for chunk in p.chunks(3, reply):
                        receive(client.notifier, chunk)
                    if len(requests) == 4:
                        for chunk in p.chunks(
                            3, p.request(8, bytes.fromhex("f201091a07ca3e0412020807"))
                        ):
                            receive(client.notifier, chunk)
                        client.drop()

    client.write_gatt_char.side_effect = respond
    assert main(["capture", "test", "--shots", "--duration", "1", "-o", str(path)]) == 1
    assert requests == [data for name, data in p.startup()]
    events = list(replay(path))
    assert events[-1]["shot"] == {"shot_id": 7}
    output = capsys.readouterr().out
    assert events == [json.loads(line) for line in output.splitlines()]


def test_alternate_channel_is_passive(client, tmp_path):
    path = tmp_path / "channel.jsonl"
    client.notifier.uuid = "6a4e2810-667b-11e3-949a-0800200c9a66"

    def subscribe(sender, receive):
        for chunk in p.chunks(1, p.request(9, b"")):
            receive(sender, chunk)
        client.drop()

    client.start_notify.side_effect = subscribe
    assert main(["capture", "test", "--notify", client.notifier.uuid, "-o", str(path)]) == 1
    client.write_gatt_char.assert_not_awaited()
    assert list(replay(path))[0]["counter"] == 9
