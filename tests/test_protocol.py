import json
from pathlib import Path

import pytest
from cobs import cobs

from r10 import protocol as p
from r10.capture import replay
from r10.cli import main
from r10.session import Decoder, ShotSession

SAMPLE = Path(__file__).parents[1] / "examples/synthetic.jsonl"


def test_known_wire_values():
    assert p.crc16(b"123456789") == 0xBB3D
    assert p.startup()[0][1].hex() == "b202021a00"
    assert p.startup()[-1][1].hex() == "f2010e0a0c0a0208000a0208010a020808"
    assert p.acknowledge(p.request(258, b"")).hex() == "8813b31300020100000000000000"


def test_split_frames_at_every_byte():
    body = p.request(5, bytes(100))
    chunks = list(p.chunks(3, body))
    assert all(c[0] == 3 and len(c) <= 20 for c in chunks)
    stream = b"".join(c[1:] for c in chunks)
    for split in range(len(stream) + 1):
        d = Decoder()
        packets = [b"\x03" + stream[:split], b"\x03" + stream[split:]]
        assert [payload for packet in packets for _, payload in d.receive(packet)] == [body]


@pytest.mark.parametrize(
    "bad,reason",
    [
        (b"\x05\xff", "COBS"),
        (cobs.encode(bytes(6)), "length"),
        (cobs.encode(bytes.fromhex("060088130000")), "CRC"),
    ],
)
def test_corruption_does_not_hide_next_frame(bad, reason):
    good = next(p.chunks(1, bytes.fromhex("8813")))
    failed, recovered = list(Decoder().receive(b"\x01" + bad + good[1:]))
    assert reason in failed[0]["error"]
    assert failed[1] == b""
    assert recovered[0] == {"opcode": p.ACK}


def test_replay_shot_and_preserve_presence():
    state, event = replay(SAMPLE)
    assert state["state"] == "waiting"
    assert event["t_ms"] == 2230
    ball = event["shot"]["ball"]
    assert ball["speed_mps"] == 60
    assert ball["launch_direction_deg"] == -2
    assert ball["spin_axis_deg"] == 0
    assert "ball_type" not in ball
    assert list(replay(SAMPLE, raw=True)) == [
        json.loads(line) for line in SAMPLE.read_text().splitlines()
    ]


def test_replay_partial_and_malformed(tmp_path):
    path = tmp_path / "test.jsonl"
    path.write_text(SAMPLE.read_text().splitlines()[1] + "\n")
    assert list(replay(path))[0]["error"] == "incomplete frame"
    path.write_text(path.read_text() + "{")
    with pytest.raises(ValueError, match="line 2"):
        list(replay(path))


def test_shots_only(capsys):
    assert main(["replay", str(SAMPLE), "--shots-only"]) == 0
    assert json.loads(capsys.readouterr().out)["shot"]["shot_id"] == 7


def test_reassembled_frame_keeps_header_and_data():
    _, shot = replay(SAMPLE, frames=True)
    data = bytes.fromhex(shot.pop("payload_hex"))
    assert data[:6] == bytes.fromhex("b31307000000")
    assert p.describe(data)["shot"] == shot["shot"]


def test_unrelated_response_does_not_advance_session():
    session = ShotSession()
    list(session.advance(b"", {"session": 1}, b""))
    unrelated = p.HEADER.pack(p.RESPONSE, 9, 0, 0, 0)
    assert list(session.advance(b"\x01", {}, unrelated)) == list(
        p.chunks(1, p.acknowledge(unrelated))
    )
    assert session.waiting_for == "wake"
