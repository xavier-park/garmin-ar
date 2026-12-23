# R10 Lab

Capture Bluetooth traffic from a Garmin Approach R10 and turn it into replayable
launch events. The first milestone is to match real swings to decoded messages
and verify their units and timing. Flight prediction and AR rendering come later.

**Hardware status** — A real Approach R10 (product 3622, software code 450)
accepted the wake and shot subscription on the 2812/2822 pair. One live shot
decoded with ball, club and swing data. Treat units, signs and latency as
provisional until verified independently. The protocol may vary by firmware.

## Try it offline

Use Python 3.11 or newer. For a fresh checkout, run these commands from the repo root.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[dev]'
r10 replay examples/synthetic.jsonl
```

The example should produce a waiting event and shot 7, with a ball speed of
60 m/s, a vertical launch of 13.5° and a horizontal launch of −2°. These values
are invented to test the pipeline. Replay never opens a Bluetooth connection.

## First range session

1. Close Garmin Golf and any other client connected to the R10. Turn the monitor
   on and make it discoverable. Allow Bluetooth access for your terminal on macOS
   if prompted. Run `r10 scan` or `r10 scan --all` for unnamed devices.
2. Copy the identifier from the scan. On macOS this is a locally assigned UUID.
   Inspect the GATT table, then collect a short idle baseline.

   ```sh
   R10='paste-identifier-here'
   r10 inspect "$R10"
   r10 capture "$R10" --duration 15 -o captures/idle.jsonl
   ```

   Passive mode enables notifications on `6a4e2812…` and sends no Garmin
   application commands. Silence here is plausible. To examine a different
   characteristic, pass `--notify UUID` using a notify/indicate UUID from inspect.
   The recorder sees this client's traffic only.

3. To request shot events, run the experimental active session. It registers
   a channel, requests wake, alert capabilities and status, subscribes to alerts,
   and acknowledges device info, configuration and protobuf messages. It leaves calibration, environment and
   tee distance alone. Wait for a waiting state or the device's ready indication.

   ```sh
   r10 capture "$R10" --shots -o captures/first.jsonl
   ```

   Take a practice swing, then three distinct shots with pauses. Write down
   their order, club, approximate direction, ball type, firmware and any
   independent measurements. Press Ctrl-C to close the session. Omit `-o`
   for a unique UTC filename. Existing files are never overwritten.

4. Compare the same session at different levels of detail.

   ```sh
   r10 replay captures/first.jsonl --shots-only
   r10 replay captures/first.jsonl
   r10 replay captures/first.jsonl --frames
   r10 replay captures/first.jsonl --raw
   ```

   Check shot IDs for repeats and compare left and right shots before assigning
   signs in a renderer. Preserve the original spin axis and spin calculation code.
   Some spin values may be estimates. Host receipt times and device swing times
   use different clocks. Measure end-to-end delay with an independent impact
   timestamp before assuming a tracer can appear in flight.

## Prototype Shot Tracer

Simulate 3D aerodynamic ball flight (gravity, Reynolds/spin drag, Magnus lift,
wind, altitude, and sign-calibration toggles) and launch the interactive
broadcast-style shot tracer web UI from any decoded capture or `.shot.json`:

```sh
r10 trace                                   # auto-loads captures/ and examples/
r10 trace captures/first.jsonl --open       # open directly in your browser
r10 trace --watch captures/                 # tail active capture file and auto-play live shots
r10 trace --live "$R10" --open              # connect to R10 over BLE, record, and stream live
r10 trace --ar --live "$R10"                # HTTPS + LAN mode for phone camera CV ball lock & AR tracer
r10 trace captures/first.jsonl --summary    # print carry/apex/offline table
r10 trace captures/first.jsonl --json       # export full trajectory JSON
```

The web UI includes a 3D perspective driving-range canvas (Broadcast Tee, Follow,
Side, and Top-Down cameras), synced 2D side-elevation and dispersion charts,
club face/path and swing tempo visuals, live what-if launch sliders, multi-shot
overlay comparison, a **Randomized Pitching/Chipping Ladder Game Mode** (20–60 yd
randomized rungs, live R10 auto-scoring, 3D/AR target green & pin flag, and
session history), and **CV Golf Ball Capture & AR Tracer Overlay** (live phone
or Mac camera, recorded swing video, or driving-range photo) that locks onto the
golf ball and anchors the 3D shot tracer directly onto it.

## Reading a capture

Each JSONL record has a `kind` and monotonic milliseconds since recording began
(`t_ms`). The start record stores UTC time, device identity, GATT inventory and
mode. Each `rx` is one unmodified notification. Each `tx` is an attempted write,
logged before Bleak sends it. Both carry the characteristic UUID and hex bytes.
The end record gives the stop reason. A partial file can still be replayed.

**Keep captures private.** Raw traffic can include device identifiers or session
data. Git ignores captures and JSONL files except the synthetic example. Inspect
and redact any real sample before sharing it.

The decoder separates the channel byte, joins BLE fragments, splits on zero
delimiters, decodes COBS, and checks the length and CRC-16/ARC. Use `--frames`
to see the validated payload including the opcode. Unknown fields stay in the
capture. Missing measurements remain absent and explicit zeros stay zero.
Retransmissions are preserved. A malformed frame produces an error event and
decoding resumes at the next delimiter. Multi-frame protobuf messages are
flagged but not assembled.

## Protocol references and open questions

- The active experiment follows the channel pair and startup pattern in
  [r10-speed's BLE client](https://github.com/AndrewHanzelik/r10-speed/blob/main/src/r10/ble.js)
  and its [framing implementation](https://github.com/AndrewHanzelik/r10-speed/blob/main/src/r10/framing.js).
  It uses notifier `2812` and writer `2822` with the Garmin UUID base.
- [10over's wire notes](https://github.com/divotmaker/10over/blob/main/docs/WIRE.md)
  and [connection sequence](https://github.com/divotmaker/10over/blob/main/docs/SEQUENCE.md)
  describe another path using `2810` and `2820` with additional identity and
  capability exchanges. If startup stalls, inspect the last RX/TX records and
  inventory first. Passive decoding also recognizes `2810`. Active channel
  negotiation for that path is not implemented.
- The [partial schema](src/r10/messages.proto) uses the
  [r10-speed field map](https://github.com/AndrewHanzelik/r10-speed/blob/main/src/r10/proto.js)
  and 10over's [monitor replies](https://github.com/divotmaker/10over/blob/main/proto/monitor.proto)
  and [subscription results](https://github.com/divotmaker/10over/blob/main/proto/alerts.proto).
  The shot path is `30 → 3 → 1001 → 2`. Treat the labels as
  hypotheses until checked against reference shots. Carry and landing position
  are outside this decoder.

## Develop

```sh
python -m pytest -q
ruff check .
ruff format --check .
```

Edit `src/r10/messages.proto` to extend the schema, then regenerate its Python
binding with `python -m grpc_tools.protoc -I src --python_out=src src/r10/messages.proto`.
Add regression tests with synthetic or carefully sanitized packets. BLE access
lives in `ble.py`. Live capture and offline replay share `session.Decoder` so
changes to the protocol can be tested without the monitor.
