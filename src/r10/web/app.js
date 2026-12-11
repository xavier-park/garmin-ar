(() => {
  "use strict";

  const YARDS_PER_METER = 1.0936132983377078;
  const FEET_PER_METER = 3.280839895013123;
  const MPH_PER_MPS = 2.2369362920544025;

  const PALETTE = [
    "#38e58c", // emerald broadcast green
    "#38bdf8", // sky cyan
    "#f59e0b", // amber gold
    "#fb7185", // coral rose
    "#a78bfa", // violet
    "#2dd4bf", // teal
    "#facc15", // yellow
  ];

  const state = {
    shots: [],
    presets: [],
    selectedId: null,
    compareAll: false,
    units: "imperial", // "imperial" | "metric"
    cameraPreset: "tee", // "tee" | "follow" | "side" | "top"
    camera: {
      yaw: 0, // radians offset around target
      pitch: 0, // radians offset
      height: 1.3,
      fov: 54,
      zoom: 1.0,
    },
    bgImage: null,
    bgOpacity: 1.0,
    ar: {
      mode: "off", // "off" | "camera" | "video" | "photo"
      stream: null,
      devices: [],
      deviceId: "",
      yawDeg: 0,
      pitchDeg: 8,
      rollDeg: 0,
      depthMode: "height",
      manualDepthM: 3.0,
      showGuides: true,
      lastCvTs: 0,
      photoDirty: false,
      previewAnchor: null, // frozen anchor when previewing an offline shot in AR mode
      pendingLaunchAnchor: null, // frozen anchor immediately after optical launch while awaiting R10
      lastShotReceivedTs: 0,
      tracker: new window.R10CV.GolfBallTracker(),
    },
    knownServerShotCount: 0,
    env: {
      altitude_m: 0,
      temperature_c: 20,
      wind_speed_mps: 0,
      wind_direction_deg: 0,
      flip_launch_direction: false,
      flip_spin_axis: false,
    },
    playback: {
      playing: false,
      t: 0,
      speed: 1.0,
      lastFrameTs: 0,
    },
    originals: new Map(), // id -> deep copy of original shot ball dict
    simDebounce: null,
    ble: {
      active: false,
      address: null,
      output: null,
      devices: [],
      scanning: false,
      connecting: false,
    },
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const tracerCanvas = $("tracer-canvas");
  const sideCanvas = $("side-canvas");
  const topCanvas = $("top-canvas");
  const clubCanvas = $("club-canvas");
  const arVideo = $("ar-video");

  function allShotRecords() {
    return [...state.shots, ...state.presets];
  }

  function getSelectedShot() {
    return allShotRecords().find((s) => s.id === state.selectedId) || null;
  }

  function getVisibleShots() {
    const selected = getSelectedShot();
    if (!state.compareAll) {
      return selected ? [selected] : [];
    }
    const visible = allShotRecords().filter((s) => s._visible);
    if (selected && !visible.some((s) => s.id === selected.id)) {
      visible.push(selected);
    }
    return visible;
  }

  function getShotEndTime(rec) {
    if (!rec || !rec.flight) return 0;
    const roll = rec.flight.rollout_points || [];
    if (roll.length > 0) return roll[roll.length - 1].t_s;
    const pts = rec.flight.points || [];
    return pts.length > 0 ? pts[pts.length - 1].t_s : 0;
  }

  function getMaxEndTime(records) {
    return records.reduce((mx, r) => Math.max(mx, getShotEndTime(r)), 0);
  }

  // Formatting helpers
  function fmtDist(meters, decimals = 1) {
    if (meters == null || Number.isNaN(meters)) return "—";
    if (state.units === "imperial") {
      return `${(meters * YARDS_PER_METER).toFixed(decimals)} yd`;
    }
    return `${meters.toFixed(decimals)} m`;
  }

  function fmtHeight(meters) {
    if (meters == null || Number.isNaN(meters)) return "—";
    if (state.units === "imperial") {
      return `${(meters * YARDS_PER_METER).toFixed(1)} yd (${(meters * FEET_PER_METER).toFixed(0)} ft)`;
    }
    return `${meters.toFixed(1)} m`;
  }

  function fmtHeightShort(meters) {
    if (meters == null || Number.isNaN(meters)) return "—";
    if (state.units === "imperial") {
      return `${(meters * YARDS_PER_METER).toFixed(1)} yd`;
    }
    return `${meters.toFixed(1)} m`;
  }

  function fmtSpeed(mps) {
    if (mps == null || Number.isNaN(mps)) return "—";
    if (state.units === "imperial") {
      return `${(mps * MPH_PER_MPS).toFixed(1)} mph`;
    }
    return `${mps.toFixed(1)} m/s`;
  }

  function fmtOffline(meters) {
    if (meters == null || Number.isNaN(meters)) return "—";
    const val = state.units === "imperial" ? meters * YARDS_PER_METER : meters;
    const unit = state.units === "imperial" ? "yd" : "m";
    if (Math.abs(val) < 0.05) return `0.0 ${unit}`;
    return `${Math.abs(val).toFixed(1)} ${unit} ${val > 0 ? "R" : "L"}`;
  }

  function fmtDeg(val, signed = false) {
    if (val == null || Number.isNaN(val)) return "—";
    const sign = signed && val > 0 ? "+" : "";
    return `${sign}${val.toFixed(1)}°`;
  }

  function fmtWindDir(deg) {
    const d = ((deg % 360) + 360) % 360;
    if (d <= 22 || d >= 338) return `${deg}° (Tailwind)`;
    if (d >= 158 && d <= 202) return `${deg}° (Headwind)`;
    if (d > 22 && d < 158) return `${deg}° (L→R Cross)`;
    return `${deg}° (R→L Cross)`;
  }

  // Sample trajectory point at time t (interpolated across flight + rollout)
  function samplePointAtTime(flight, t) {
    const pts = flight.points || [];
    const roll = flight.rollout_points || [];
    const combined = roll.length > 0 ? pts.concat(roll) : pts;
    if (combined.length === 0) {
      return { t_s: 0, x_m: 0, y_m: 0, z_m: 0, speed_mps: 0 };
    }
    if (t <= combined[0].t_s) return combined[0];
    const last = combined[combined.length - 1];
    if (t >= last.t_s) return last;

    // Binary search for segment
    let lo = 0;
    let hi = combined.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (combined[mid].t_s <= t) lo = mid;
      else hi = mid;
    }
    const a = combined[lo];
    const b = combined[hi];
    const dt = b.t_s - a.t_s;
    const u = dt > 1e-6 ? (t - a.t_s) / dt : 0;
    return {
      t_s: t,
      x_m: a.x_m + (b.x_m - a.x_m) * u,
      y_m: a.y_m + (b.y_m - a.y_m) * u,
      z_m: a.z_m + (b.z_m - a.z_m) * u,
      speed_mps: a.speed_mps + (b.speed_mps - a.speed_mps) * u,
    };
  }

  // Assign colors & visibility flags
  function prepareRecords(records, offset = 0, defaultVisible = true) {
    return records.map((rec, i) => {
      if (!state.originals.has(rec.id)) {
        state.originals.set(rec.id, JSON.parse(JSON.stringify(rec.shot)));
      }
      return {
        ...rec,
        _color: rec._color || PALETTE[(offset + i) % PALETTE.length],
        _visible: rec._visible !== undefined ? rec._visible : defaultVisible,
      };
    });
  }

  // API Calls & R10 Bluetooth UI
  function renderBleUI(liveStatus) {
    const btn = $("btn-ble-toggle");
    const lbl = $("ble-btn-label");
    const badge = $("ble-pop-state");
    const detail = $("ble-pop-detail");
    const btnAuto = $("btn-ble-autoconnect");
    const btnScan = $("btn-ble-scan");
    const btnDisc = $("btn-ble-disconnect");

    const st = liveStatus?.state || "idle";
    const isBusy =
      state.ble.scanning ||
      state.ble.connecting ||
      ["scanning", "connecting", "handshake"].includes(st);
    const isLive =
      state.ble.active &&
      ["ready", "waiting", "recording", "processing", "interference_test", "standby"].includes(st);

    btn.classList.remove("connected", "busy");
    if (isLive) {
      btn.classList.add("connected");
      lbl.textContent = st === "processing" ? "R10 Processing" : "R10 Connected";
      badge.textContent = st;
    } else if (isBusy) {
      btn.classList.add("busy");
      lbl.textContent = state.ble.scanning ? "Scanning…" : "Connecting…";
      badge.textContent = state.ble.scanning ? "scanning" : st;
    } else {
      lbl.textContent = "Connect R10";
      badge.textContent = st === "error" ? "error" : "disconnected";
    }

    if (liveStatus?.detail && liveStatus.mode !== "offline") {
      detail.textContent = state.ble.output
        ? `${liveStatus.detail} · Recording to ${state.ble.output}`
        : liveStatus.detail;
    } else {
      detail.textContent =
        "Click Auto-Connect to wake and pair with your Garmin Approach R10 over Bluetooth.";
    }

    btnAuto.disabled = isBusy;
    btnScan.disabled = isBusy;
    btnAuto.classList.toggle("hidden", state.ble.active);
    btnDisc.classList.toggle("hidden", !state.ble.active);

    const list = $("ble-device-list");
    list.innerHTML = "";
    const devices = state.ble.devices || [];
    if (devices.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pane-desc";
      empty.style.margin = "2px 0 0";
      empty.textContent = "No R10 devices cached yet. Click Scan Nearby or Auto-Connect.";
      list.appendChild(empty);
      return;
    }

    for (const dev of devices) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `ble-device-row${
        state.ble.active && state.ble.address === dev.address ? " active-dev" : ""
      }`;
      const rssiText =
        dev.rssi != null ? `${dev.rssi} dBm` : dev.saved ? "Saved" : "Ready";
      row.innerHTML = `<div><div class="ble-dev-name">${dev.name || "Approach R10"}</div><div class="ble-dev-addr">${dev.address}</div></div><span class="ble-dev-rssi">${rssiText}</span>`;
      row.addEventListener("click", () => bleConnect(dev.address));
      list.appendChild(row);
    }
  }

  function applyBleState(bleData) {
    if (!bleData) return;
    state.ble.active = !!bleData.active;
    state.ble.address = bleData.address || null;
    state.ble.output = bleData.output || null;
    if (Array.isArray(bleData.devices)) state.ble.devices = bleData.devices;
    renderBleUI(bleData.status);
  }

  async function bleScan() {
    state.ble.scanning = true;
    renderBleUI({ mode: "live", state: "scanning", detail: "Scanning for nearby Approach R10..." });
    try {
      const res = await fetch("/api/ble/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeout: 4.5 }),
      });
      const data = await res.json();
      if (!res.ok) {
        $("ble-pop-detail").textContent = data.error || "Bluetooth scan failed.";
      } else {
        applyBleState(data.ble);
        if ((data.devices || []).length === 0) {
          $("ble-pop-detail").textContent =
            "No Approach R10 advertising right now. Power on your R10 and close Garmin Golf.";
        }
      }
    } catch (err) {
      $("ble-pop-detail").textContent = `Scan error: ${err.message || err}`;
    } finally {
      state.ble.scanning = false;
      renderBleUI();
    }
  }

  async function bleConnect(address = null) {
    state.ble.connecting = true;
    renderBleUI({
      mode: "live",
      state: "connecting",
      detail: address ? `Connecting to ${address.slice(0, 8)}...` : "Auto-connecting to Approach R10...",
    });
    try {
      const res = await fetch("/api/ble/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
      });
      const data = await res.json();
      if (data.ble) applyBleState(data.ble);
      if (!res.ok) {
        $("ble-pop-detail").textContent = data.error || "Failed to connect to R10.";
      }
    } catch (err) {
      $("ble-pop-detail").textContent = `Connect error: ${err.message || err}`;
    } finally {
      state.ble.connecting = false;
      renderBleUI();
    }
  }

  async function bleDisconnect() {
    try {
      const res = await fetch("/api/ble/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json();
      if (data.ble) applyBleState(data.ble);
    } catch (err) {
      $("ble-pop-detail").textContent = `Disconnect error: ${err.message || err}`;
    }
  }

  function updateLiveStatus(status) {
    const pill = $("live-pill");
    const text = $("live-pill-text");
    if (status && ["error", "disconnected"].includes(status.state)) {
      state.ble.active = false;
    } else if (
      status &&
      status.mode === "live" &&
      ["scanning", "connecting", "handshake", "ready", "waiting", "recording", "processing"].includes(
        status.state
      )
    ) {
      state.ble.active = true;
    }

    // Freeze the golf ball's pre-shot position the instant R10 detects swing start / processing
    if (isARActive() && status) {
      if (status.state === "recording") {
        state.ar.tracker.capturePreShotAnchor("r10_recording");
      } else if (status.state === "processing") {
        state.ar.tracker.capturePreShotAnchor("r10_processing");
      } else if (status.state === "waiting") {
        // Practice swing / misread returned to waiting without a shot: clear stale pre-shot snapshot
        if (performance.now() - state.ar.lastShotReceivedTs > 2000) {
          state.ar.tracker.clearPendingPreShot();
        }
        if (
          state.ar.pendingLaunchAnchor &&
          performance.now() - state.ar.pendingLaunchAnchor.ts > 6000
        ) {
          state.ar.pendingLaunchAnchor = null;
        }
      }
    }

    renderBleUI(status);

    if (!status || status.mode === "offline") {
      pill.classList.add("hidden");
      return;
    }
    pill.classList.remove("hidden", "state-processing", "state-error", "state-disconnected");
    if (status.state === "processing") pill.classList.add("state-processing");
    if (status.state === "error") pill.classList.add("state-error");
    if (status.state === "disconnected") pill.classList.add("state-disconnected");
    text.textContent = status.detail || `${status.mode}: ${status.state}`;
  }

  function hasCustomEnvironment() {
    const e = state.env;
    return (
      e.altitude_m !== 0 ||
      e.temperature_c !== 20 ||
      e.wind_speed_mps !== 0 ||
      e.flip_launch_direction ||
      e.flip_spin_axis
    );
  }

  async function ingestLiveShot(raw) {
    if (!raw || state.shots.some((s) => s.id === raw.id)) return false;
    // Synchronously capture pre-shot ball position BEFORE any await so next balls cannot overwrite it
    const tr = state.ar.tracker;
    const preShotAnchor = isARActive()
      ? tr.consumePreShotAnchor() || state.ar.pendingLaunchAnchor || tr.anchor || tr.ball
      : null;
    state.ar.pendingLaunchAnchor = null;
    state.ar.lastShotReceivedTs = performance.now();
    const [prepared] = prepareRecords([raw], state.shots.length, true);
    if (preShotAnchor) {
      prepared._arAnchor = {
        u: preShotAnchor.u,
        v: preShotAnchor.v,
        rNorm: preShotAnchor.rNorm,
        source: "pre_shot",
      };
    }
    if (hasCustomEnvironment()) {
      await resimulateShot(prepared);
    }
    state.shots.unshift(prepared);
    state.knownServerShotCount = Math.max(state.knownServerShotCount, state.shots.length);
    renderShotLists();
    selectShot(prepared.id, true);
    return true;
  }

  function connectLiveStream() {
    if (typeof EventSource !== "undefined") {
      const es = new EventSource("/api/stream");
      es.addEventListener("status", (ev) => {
        try {
          updateLiveStatus(JSON.parse(ev.data));
        } catch {
          // ignore malformed status
        }
      });
      es.addEventListener("shot", async (ev) => {
        try {
          await ingestLiveShot(JSON.parse(ev.data));
        } catch (err) {
          console.error("Failed to process live shot event:", err);
        }
      });
    }

    // Lightweight SSE-backup sync (1.5s): protects iOS Safari over self-signed HTTPS if SSE stalls
    setInterval(async () => {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (!res.ok) return;
        const h = await res.json();
        if (h.live) updateLiveStatus(h.live);
        if (typeof h.shot_count === "number" && h.shot_count > state.knownServerShotCount) {
          const sRes = await fetch("/api/shots", { cache: "no-store" });
          if (!sRes.ok) return;
          const sData = await sRes.json();
          const serverShots = sData.shots || [];
          state.knownServerShotCount = serverShots.length;
          // Ingest any brand-new shots (newest first, preserving order)
          const newestMissing = serverShots.filter(
            (s) => !state.shots.some((existing) => existing.id === s.id)
          );
          for (let i = newestMissing.length - 1; i >= 0; i--) {
            await ingestLiveShot(newestMissing[i]);
          }
        }
      } catch {
        // ignore transient network glitches
      }
    }, 1500);
  }

  async function loadInitialShots() {
    const res = await fetch("/api/shots");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.shots = prepareRecords(data.shots || [], 0, true);
    state.knownServerShotCount = state.shots.length;
    state.presets = prepareRecords(data.presets || [], state.shots.length, false);
    if (data.ble) applyBleState(data.ble);
    if (data.live) updateLiveStatus(data.live);

    if (state.shots.length > 0) {
      selectShot(state.shots[0].id, true);
    } else if (state.presets.length > 0) {
      selectShot(state.presets[0].id, true);
    }
    renderShotLists();
    updateUI();
  }

  async function resimulateShot(rec) {
    const res = await fetch("/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shot: rec.shot, environment: state.env }),
    });
    if (!res.ok) return;
    const data = await res.json();
    rec.flight = data.flight;
  }

  async function resimulateAllVisible() {
    const all = allShotRecords();
    await Promise.all(all.map((rec) => resimulateShot(rec)));
    const endT = getMaxEndTime(getVisibleShots());
    state.playback.t = Math.min(state.playback.t, endT || 0);
    renderShotLists();
    updateUI();
  }

  async function handleFileUpload(files) {
    let addedCount = 0;
    let firstNewId = null;
    for (const file of files) {
      const content = await file.text();
      const res = await fetch("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: file.name,
          content,
          environment: state.env,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || `Failed to parse ${file.name}`);
        continue;
      }
      const prepared = prepareRecords(data.shots || [], state.shots.length + addedCount, true);
      if (prepared.length === 0) {
        alert(`No decoded shot events found in ${file.name}`);
        continue;
      }
      state.shots.unshift(...prepared);
      addedCount += prepared.length;
      if (!firstNewId) firstNewId = prepared[0].id;
    }
    if (firstNewId) {
      renderShotLists();
      selectShot(firstNewId, true);
    }
  }

  // Selection & Playback
  function capturePreviewAnchorIfNeeded(rec) {
    if (!isARActive() || !rec || rec._arAnchor) return;
    const tr = state.ar.tracker;
    const src = tr.preShotAnchor || tr.launchAnchor || tr.anchor || tr.ball;
    if (src) {
      state.ar.previewAnchor = {
        u: src.u,
        v: src.v,
        rNorm: src.rNorm,
        source: "preview",
      };
    }
  }

  function selectShot(id, autoPlay = false) {
    state.selectedId = id;
    const rec = getSelectedShot();
    if (rec) {
      rec._visible = true;
      syncSandboxSliders(rec);
      if (isARActive()) {
        capturePreviewAnchorIfNeeded(rec);
      }
    }
    renderShotLists();
    if (autoPlay) {
      restartPlayback();
    } else {
      state.playback.t = getMaxEndTime(getVisibleShots());
      updateUI();
    }
  }

  function restartPlayback() {
    if (isARActive()) {
      capturePreviewAnchorIfNeeded(getSelectedShot());
    }
    state.playback.t = 0;
    state.playback.playing = true;
    state.playback.lastFrameTs = performance.now();
    updatePlayButton();
    updateUI();
  }

  function togglePlayback() {
    const maxT = getMaxEndTime(getVisibleShots());
    if (!state.playback.playing && state.playback.t >= maxT - 0.02) {
      state.playback.t = 0;
    }
    state.playback.playing = !state.playback.playing;
    state.playback.lastFrameTs = performance.now();
    updatePlayButton();
  }

  function updatePlayButton() {
    $("btn-play").textContent = state.playback.playing ? "❚❚" : "▶";
  }

  // Sidebar Shot Lists
  function renderShotLists() {
    $("shot-count-badge").textContent = String(state.shots.length);
    renderListContainer($("local-shots-list"), state.shots);
    renderListContainer($("preset-shots-list"), state.presets);
  }

  function renderListContainer(container, records) {
    container.innerHTML = "";
    if (records.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pane-desc";
      empty.style.padding = "4px 6px";
      empty.textContent = "No local captures loaded yet.";
      container.appendChild(empty);
      return;
    }
    for (const rec of records) {
      const item = document.createElement("div");
      item.className = `shot-item${rec.id === state.selectedId ? " selected" : ""}`;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!rec._visible;
      cb.title = "Include in Overlay All comparison";
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
        rec._visible = cb.checked;
        updateUI();
      });

      const dot = document.createElement("span");
      dot.className = "shot-color";
      dot.style.background = rec._color;
      dot.style.boxShadow = `0 0 8px ${rec._color}`;

      const meta = document.createElement("div");
      meta.className = "shot-meta";

      const title = document.createElement("div");
      title.className = "shot-title";
      title.textContent = rec.label;

      if (rec.source_kind === "live") {
        const tag = document.createElement("span");
        tag.className = "shot-tag";
        tag.textContent = "LIVE";
        title.appendChild(tag);
      } else if (rec.source_kind === "capture") {
        const tag = document.createElement("span");
        tag.className = "shot-tag";
        tag.textContent = "R10";
        title.appendChild(tag);
      } else if (rec.source_kind === "example") {
        const tag = document.createElement("span");
        tag.className = "shot-tag example";
        tag.textContent = "SYNTH";
        title.appendChild(tag);
      }

      const sub = document.createElement("div");
      sub.className = "shot-sub";
      const m = rec.flight?.metrics;
      const ball = rec.shot?.ball || {};
      sub.innerHTML = `<span>${fmtDist(m?.carry_m, 1)}</span><span>${fmtSpeed(ball.speed_mps)}</span><span>${fmtDeg(ball.launch_angle_deg)}</span>`;

      meta.appendChild(title);
      meta.appendChild(sub);

      item.appendChild(cb);
      item.appendChild(dot);
      item.appendChild(meta);

      item.addEventListener("click", () => selectShot(rec.id, true));
      container.appendChild(item);
    }
  }

  // Telemetry & Club Delivery UI
  function updateTelemetryUI() {
    const rec = getSelectedShot();
    if (!rec || !rec.flight) return;
    const m = rec.flight.metrics;
    const ball = rec.shot.ball || {};
    const club = rec.shot.club || {};

    $("m-carry").textContent = fmtDist(m.carry_m, 1);
    $("m-total").textContent = fmtDist(m.total_m, 1);
    $("m-apex").textContent = fmtHeightShort(m.apex_m);
    $("m-offline").textContent = fmtOffline(m.offline_m);

    $("m-ball-speed").textContent = fmtSpeed(ball.speed_mps);
    $("m-launch-angle").textContent = fmtDeg(ball.launch_angle_deg);

    const effDir =
      (ball.launch_direction_deg ?? 0) * (state.env.flip_launch_direction ? -1 : 1);
    const effAxis =
      (ball.spin_axis_deg ?? 0) * (state.env.flip_spin_axis ? -1 : 1);

    $("m-launch-dir").textContent =
      ball.launch_direction_deg != null
        ? `${Math.abs(effDir).toFixed(1)}° ${effDir > 0.05 ? "R" : effDir < -0.05 ? "L" : ""}`
        : "—";
    $("m-total-spin").textContent =
      ball.total_spin_rpm != null ? `${Math.round(ball.total_spin_rpm)} rpm` : "—";
    $("m-spin-split").textContent = `${Math.round(m.backspin_rpm)} / ${Math.round(m.sidespin_rpm)}`;
    $("m-spin-axis").textContent =
      ball.spin_axis_deg != null
        ? `${Math.abs(effAxis).toFixed(1)}° ${effAxis > 0.05 ? "R" : effAxis < -0.05 ? "L" : ""}`
        : "—";
    $("m-flight-time").textContent = `${m.flight_time_s.toFixed(2)} s`;
    $("m-land-angle").textContent = `${m.landing_angle_deg.toFixed(1)}°`;

    // Club metrics
    $("m-club-speed").textContent = club.speed_mps != null ? fmtSpeed(club.speed_mps) : "—";
    $("m-smash").textContent = m.smash_factor != null ? m.smash_factor.toFixed(2) : "—";
    $("m-face").textContent = fmtDeg(club.face_deg, true);
    $("m-path").textContent = fmtDeg(club.path_deg, true);
    $("m-f2p").textContent = fmtDeg(m.face_to_path_deg, true);
    $("m-attack").textContent = fmtDeg(club.attack_deg, true);

    // Swing tempo
    if (m.backswing_ms != null && m.downswing_ms != null) {
      const totalSwing = m.backswing_ms + m.downswing_ms;
      const backPct = Math.max(10, Math.min(90, (m.backswing_ms / totalSwing) * 100));
      $("m-tempo").textContent = `${m.swing_tempo.toFixed(2)} : 1`;
      $("tempo-back-bar").style.width = `${backPct}%`;
      $("tempo-down-bar").style.width = `${100 - backPct}%`;
      $("m-backswing").textContent = `Back: ${m.backswing_ms} ms`;
      $("m-downswing").textContent = `Down: ${m.downswing_ms} ms`;
    } else {
      $("m-tempo").textContent = "—";
      $("m-backswing").textContent = "Back: —";
      $("m-downswing").textContent = "Down: —";
    }

    drawClubDiagram(club.face_deg, club.path_deg);
    updateScrubberMarkers(rec);
  }

  function updateScrubberMarkers(rec) {
    const markers = $("scrubber-markers");
    markers.innerHTML = "";
    const maxT = getMaxEndTime(getVisibleShots());
    if (!rec?.flight || maxT <= 0) return;

    const m = rec.flight.metrics;
    const apexPct = Math.min(100, Math.max(0, (m.apex_t_s / maxT) * 100));
    const landPct = Math.min(100, Math.max(0, (m.flight_time_s / maxT) * 100));

    const apexPin = document.createElement("div");
    apexPin.className = "scrubber-pin apex";
    apexPin.style.left = `${apexPct}%`;
    apexPin.title = `Apex at ${m.apex_t_s.toFixed(2)}s`;

    const landPin = document.createElement("div");
    landPin.className = "scrubber-pin land";
    landPin.style.left = `${landPct}%`;
    landPin.title = `Landing at ${m.flight_time_s.toFixed(2)}s`;

    markers.appendChild(apexPin);
    markers.appendChild(landPin);
  }

  function syncSandboxSliders(rec) {
    const ball = rec.shot.ball || {};
    const speed = Number(ball.speed_mps ?? 50);
    const launch = Number(ball.launch_angle_deg ?? 14);
    const dir = Number(ball.launch_direction_deg ?? 0);
    const spin = Number(ball.total_spin_rpm ?? 3500);
    const axis = Number(ball.spin_axis_deg ?? 0);

    $("s-speed").value = String(Math.min(85, Math.max(15, speed)));
    $("s-launch").value = String(Math.min(48, Math.max(4, launch)));
    $("s-dir").value = String(Math.min(20, Math.max(-20, dir)));
    $("s-spin").value = String(Math.min(11500, Math.max(1000, spin)));
    $("s-axis").value = String(Math.min(35, Math.max(-35, axis)));

    updateSandboxLabels();
  }

  function updateSandboxLabels() {
    const spd = Number($("s-speed").value);
    $("v-speed").textContent = fmtSpeed(spd);
    $("v-launch").textContent = `${Number($("s-launch").value).toFixed(1)}°`;
    $("v-dir").textContent = `${Number($("s-dir").value).toFixed(1)}°`;
    $("v-spin").textContent = `${Math.round(Number($("s-spin").value))} rpm`;
    $("v-axis").textContent = `${Number($("s-axis").value).toFixed(1)}°`;
  }

  // Top-down Club Face vs Path diagram
  function drawClubDiagram(faceDeg, pathDeg) {
    const ctx = clubCanvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const w = 124;
    const h = 124;
    if (clubCanvas.width !== w * dpr) {
      clubCanvas.width = w * dpr;
      clubCanvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2 + 4;

    // Target line (vertical dashed)
    ctx.strokeStyle = "rgba(148,163,184,0.3)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, 12);
    ctx.lineTo(cx, h - 10);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = "rgba(148,163,184,0.7)";
    ctx.font = "9px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("TARGET", cx, 10);

    // Golf ball
    ctx.fillStyle = "#f8fafc";
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI * 2);
    ctx.fill();

    // Club path arrow (exaggerated 2x for readability)
    if (pathDeg != null) {
      const pr = ((pathDeg * 2.0) * Math.PI) / 180;
      const dx = Math.sin(pr);
      const dy = -Math.cos(pr);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(cx - dx * 34, cy - dy * 34);
      ctx.lineTo(cx + dx * 34, cy + dy * 34);
      ctx.stroke();

      // Arrowhead
      const tipX = cx + dx * 34;
      const tipY = cy + dy * 34;
      ctx.fillStyle = "#38bdf8";
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - dx * 7 - dy * 4, tipY - dy * 7 + dx * 4);
      ctx.lineTo(tipX - dx * 7 + dy * 4, tipY - dy * 7 - dx * 4);
      ctx.closePath();
      ctx.fill();
    }

    // Club face bar (perpendicular to face normal, exaggerated 2x)
    if (faceDeg != null) {
      const fr = ((faceDeg * 2.0) * Math.PI) / 180;
      // Normal points along (sin(fr), -cos(fr)); face line is perpendicular (cos(fr), sin(fr))
      const fx = Math.cos(fr);
      const fy = Math.sin(fr);
      ctx.strokeStyle = "#38e58c";
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(cx - fx * 22, cy - fy * 22 + 8);
      ctx.lineTo(cx + fx * 22, cy + fy * 22 + 8);
      ctx.stroke();
      ctx.lineCap = "butt";
    }

    if (faceDeg == null && pathDeg == null) {
      ctx.fillStyle = "rgba(148,163,184,0.6)";
      ctx.font = "10px sans-serif";
      ctx.fillText("No club data", cx, h - 14);
    }
  }

  // 3D Vector Math & Camera Projection
  function vecSub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  }
  function vecCross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
  }
  function vecDot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }
  function vecNorm(a) {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  }

  function computeCamera(visibleShots, primaryShot, t) {
    let maxCarry = 80;
    let maxApex = 18;
    for (const s of visibleShots) {
      const m = s.flight?.metrics;
      if (m) {
        maxCarry = Math.max(maxCarry, m.total_m || m.carry_m || 60);
        maxApex = Math.max(maxApex, m.apex_m || 15);
      }
    }

    let pos;
    let target;
    let up = [0, 1, 0];

    if (state.cameraPreset === "tee") {
      const distBack = 7.5 / state.camera.zoom;
      const basePos = [0, state.camera.height, -distBack];
      const lookZ = Math.max(45, maxCarry * 0.62);
      const lookY = Math.max(3.5, maxApex * 0.34);
      target = [0, lookY, lookZ];

      // Apply user orbit yaw/pitch around tee
      const r = Math.hypot(basePos[0] - 0, basePos[2] - 0);
      const yaw = state.camera.yaw;
      pos = [
        -Math.sin(yaw) * r,
        Math.max(0.4, state.camera.height + state.camera.pitch * 18),
        -Math.cos(yaw) * r,
      ];
      target = [
        Math.sin(yaw) * lookZ * 0.35,
        Math.max(0.5, lookY - state.camera.pitch * 26),
        lookZ,
      ];
    } else if (state.cameraPreset === "follow" && primaryShot?.flight) {
      const pt = samplePointAtTime(primaryShot.flight, t);
      const followBack = 14 / state.camera.zoom;
      pos = [
        pt.x_m * 0.72 + Math.sin(state.camera.yaw) * 10,
        Math.max(2.2, pt.y_m * 0.65 + 3.2 + state.camera.pitch * 12),
        pt.z_m - followBack,
      ];
      target = [pt.x_m, Math.max(1.2, pt.y_m * 0.85), pt.z_m + 35];
    } else if (state.cameraPreset === "side") {
      const midZ = maxCarry * 0.5;
      const sideDist = Math.max(65, maxCarry * 0.92) / state.camera.zoom;
      const yaw = Math.PI / 2 + state.camera.yaw;
      pos = [
        Math.sin(yaw) * sideDist,
        Math.max(4, maxApex * 0.55 + state.camera.pitch * 30),
        midZ - Math.cos(yaw) * sideDist,
      ];
      target = [0, maxApex * 0.42, midZ];
    } else {
      // Top-down perspective
      const midZ = maxCarry * 0.5;
      const height = Math.max(85, maxCarry * 1.15) / state.camera.zoom;
      pos = [Math.sin(state.camera.yaw) * 20, height, midZ - 12];
      target = [0, 0, midZ];
      up = [0, 0, 1];
    }

    const forward = vecNorm(vecSub(target, pos));
    let right = vecCross(up, forward);
    if (Math.hypot(right[0], right[1], right[2]) < 1e-4) {
      right = [1, 0, 0];
    } else {
      right = vecNorm(right);
    }
    const camUp = vecCross(forward, right);
    return { pos, forward, right, camUp, fovRad: (state.camera.fov * Math.PI) / 180 };
  }

  function project(pt, cam, width, height) {
    const d = [pt[0] - cam.pos[0], pt[1] - cam.pos[1], pt[2] - cam.pos[2]];
    const rz = vecDot(d, cam.forward);
    if (rz <= 0.25) return null;
    const rx = vecDot(d, cam.right);
    const ry = vecDot(d, cam.camUp);
    const f = (height * 0.5) / Math.tan(cam.fovRad * 0.5);
    return {
      x: width * 0.5 + (rx / rz) * f,
      y: height * 0.5 - (ry / rz) * f,
      z: rz,
      scale: f / rz,
    };
  }

  // Resize canvas crisply for DPR
  function syncCanvasSize(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(10, Math.round(rect.width));
    const h = Math.max(10, Math.round(rect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  // AR Camera, Video & CV Ball Tracking Helpers
  function isARActive() {
    return state.ar.mode !== "off";
  }

  function updateARChrome() {
    const active = isARActive();
    $("cv-hud").classList.toggle("hidden", !active);
    $("ar-canvas-actions").classList.toggle("hidden", !active);
    $("btn-ar-camera").classList.toggle("active", state.ar.mode === "camera");
    $("btn-ar-camera").textContent = state.ar.mode === "camera" ? "Stop Camera" : "AR Camera";
    $("btn-ar-start-pane").textContent = state.ar.mode === "camera" ? "Stop Camera" : "Start Camera";
    $("btn-ar-switch-cam").classList.toggle(
      "hidden",
      state.ar.mode !== "camera" || state.ar.devices.length < 2
    );
    $("canvas-hint").textContent = active
      ? "Tap golf ball to CV lock · Drag to align target & horizon · Double-click to auto-scan"
      : "Drag to orbit · Scroll to zoom · Space to play/pause";
  }

  function updateCVStatusHUD(depthM, primaryShot) {
    const tr = state.ar.tracker;
    const hud = $("cv-hud");
    const txt = $("cv-status-text");
    hud.classList.remove("locked", "launched");

    const pinnedTag = primaryShot?._arAnchor ? " · Tracer pinned to pre-shot" : "";

    if (tr.status === "locked") {
      hud.classList.add("locked");
      const gTxt = tr.requireGreen ? ` · Green ${Math.round((tr.greenSupport || 0) * 100)}%` : "";
      txt.textContent = `CV: Ball Locked (${Math.round(tr.confidence * 100)}%${gTxt})${pinnedTag}`;
    } else if (tr.status === "launched") {
      hud.classList.add("launched");
      txt.textContent = "CV: Ball Launched — pre-shot origin frozen";
    } else if (tr.status === "manual") {
      hud.classList.add("locked");
      txt.textContent = `AR: Manual Tee Anchor${pinnedTag}`;
    } else if (tr.requireGreen && tr.greenCoverage < 0.015) {
      txt.textContent = "CV: Aim at green turf/mat (or lower Green Strictness)";
    } else if (tr.requireGreen) {
      txt.textContent = `CV: Scanning green turf (${Math.round(tr.greenCoverage * 100)}%)${pinnedTag}`;
    } else {
      txt.textContent = `CV: Searching for golf ball…${pinnedTag}`;
    }

    if (depthM != null) {
      $("v-ar-depth").textContent = `${depthM.toFixed(1)} m`;
    }
    if (tr.fps > 0) {
      $("v-cv-fps").textContent = `${tr.lastDetectMs.toFixed(1)} ms`;
    }
  }

  async function refreshCameraDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const cams = all.filter((d) => d.kind === "videoinput");
      state.ar.devices = cams;
      const sel = $("ar-camera-select");
      const current = state.ar.deviceId;
      sel.innerHTML = '<option value="">Default (Rear / Back Camera)</option>';
      cams.forEach((cam, i) => {
        const opt = document.createElement("option");
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `Camera ${i + 1}`;
        if (cam.deviceId === current) opt.selected = true;
        sel.appendChild(opt);
      });
      updateARChrome();
    } catch {
      // ignore permission-limited device enumeration
    }
  }

  function stopARSource() {
    if (state.ar.stream) {
      for (const track of state.ar.stream.getTracks()) track.stop();
      state.ar.stream = null;
    }
    if (arVideo.srcObject) arVideo.srcObject = null;
    if (arVideo.src) {
      URL.revokeObjectURL(arVideo.src);
      arVideo.removeAttribute("src");
      arVideo.load();
    }
    state.bgImage = null;
    state.ar.mode = "off";
    state.ar.previewAnchor = null;
    state.ar.pendingLaunchAnchor = null;
    state.ar.tracker.clearAnchor();
    $("main-canvas-card").classList.remove("ar-fullscreen");
    updateARChrome();
    updateUI();
  }

  async function startARCamera(deviceId = "") {
    if (!navigator.mediaDevices?.getUserMedia) {
      alert(
        "Camera access is unavailable in this browser context. If opening on your phone over Wi-Fi, start the server with:\n\nr10 trace --ar"
      );
      return;
    }
    stopARSource();

    const videoConstraints = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
      state.ar.stream = stream;
      state.ar.deviceId = deviceId;
      state.ar.mode = "camera";
      state.ar.previewAnchor = null;
      state.ar.pendingLaunchAnchor = null;
      state.ar.tracker.reset();
      arVideo.srcObject = stream;
      await arVideo.play();
      await refreshCameraDevices();
      updateARChrome();
      drawMain3D();
    } catch (err) {
      alert(`Could not start camera: ${err.message || err}`);
      stopARSource();
    }
  }

  function startARVideoFile(file) {
    stopARSource();
    const url = URL.createObjectURL(file);
    arVideo.src = url;
    arVideo.loop = true;
    arVideo.muted = true;
    state.ar.mode = "video";
    state.ar.tracker.reset();
    arVideo.play().catch(() => {});
    updateARChrome();
    drawMain3D();
  }

  function drawCoverMedia(ctx, source, w, h, opacity) {
    const sw = source.videoWidth || source.naturalWidth || source.width;
    const sh = source.videoHeight || source.naturalHeight || source.height;
    if (!sw || !sh) return;
    const scale = Math.max(w / sw, h / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.drawImage(source, (w - dw) * 0.5, (h - dh) * 0.5, dw, dh);
    ctx.restore();
  }

  // Render Main 3D Broadcast Driving Range & Shot Tracer
  function drawMain3D() {
    const { ctx, w, h } = syncCanvasSize(tracerCanvas);
    const visible = getVisibleShots();
    const primary = getSelectedShot();
    const t = state.playback.t;

    // AR Camera / Swing Video / CV-Locked Photo Mode
    if (isARActive()) {
      ctx.fillStyle = "#060a10";
      ctx.fillRect(0, 0, w, h);

      const now = performance.now();
      let mediaSource = null;
      if ((state.ar.mode === "camera" || state.ar.mode === "video") && arVideo.readyState >= 2) {
        mediaSource = arVideo;
        drawCoverMedia(ctx, arVideo, w, h, state.bgOpacity);
        if (now - state.ar.lastCvTs >= 33) {
          state.ar.lastCvTs = now;
          state.ar.tracker.processFrame(arVideo, w, h);
        }
      } else if (state.ar.mode === "photo" && state.bgImage) {
        mediaSource = state.bgImage;
        drawCoverMedia(ctx, state.bgImage, w, h, state.bgOpacity);
        if (state.ar.photoDirty) {
          state.ar.photoDirty = false;
          state.ar.tracker.processFrame(state.bgImage, w, h);
        }
      }

      const arOpts = {
        fovYDeg: state.camera.fov,
        yawDeg: state.ar.yawDeg,
        pitchDeg: state.ar.pitchDeg,
        rollDeg: state.ar.rollDeg,
        cameraHeightM: state.camera.height,
        depthMode: state.ar.depthMode,
        manualDepthM: state.ar.manualDepthM,
      };

      const tr = state.ar.tracker;
      const liveAnchor = tr.anchor ||
        tr.ball || { u: 0.5, v: 0.78, rNorm: 0.015, source: "default" };
      const liveProj = window.R10CV.createARProjection(w, h, liveAnchor, arOpts);

      window.R10CV.drawARGuides(ctx, w, h, liveProj, tr, state.units, state.ar.showGuides);

      // Auto-expire launch pulse after 5s if no R10 shot arrived (e.g. ball picked up by hand)
      if (state.ar.pendingLaunchAnchor && now - state.ar.pendingLaunchAnchor.ts > 5000) {
        state.ar.pendingLaunchAnchor = null;
      }

      if (state.ar.pendingLaunchAnchor) {
        const launchProj = window.R10CV.createARProjection(
          w,
          h,
          state.ar.pendingLaunchAnchor,
          arOpts
        );
        window.R10CV.drawLaunchPulse(ctx, w, h, launchProj, now);
      }

      const ordered = [...visible].sort((a, b) =>
        a.id === state.selectedId ? 1 : b.id === state.selectedId ? -1 : 0
      );
      for (const rec of ordered) {
        const isPrimary = rec.id === state.selectedId;
        // Project each shot from its own frozen pre-shot ball position — NOT whatever new ball is on green
        const shotAnchor =
          rec._arAnchor ||
          tr.launchAnchor ||
          tr.preShotAnchor ||
          state.ar.previewAnchor ||
          liveAnchor;
        const shotProj = window.R10CV.createARProjection(w, h, shotAnchor, arOpts);
        if (rec._arAnchor || state.ar.previewAnchor) {
          window.R10CV.drawShotOriginMarker(ctx, w, h, shotProj, rec._color, isPrimary);
        }
        drawShotArc3D(ctx, shotProj.project, rec, t, isPrimary);
      }

      if (mediaSource) {
        updateCVStatusHUD(liveProj.depthM, primary);
      }
      updateTVBug(primary, t);
      return;
    }

    const cam = computeCamera(visible, primary, t);
    const projectFn = (pt) => project(pt, cam, w, h);

    // Compute horizon line Y
    const horizonPt = projectFn([
      cam.pos[0] + cam.forward[0] * 1000,
      0,
      cam.pos[2] + cam.forward[2] * 1000,
    ]);
    const horizonY = horizonPt ? Math.max(0, Math.min(h, horizonPt.y)) : h * 0.44;

    // Broadcast Twilight Sky Gradient
    const sky = ctx.createLinearGradient(0, 0, 0, Math.max(10, horizonY + 20));
    sky.addColorStop(0, "#081426");
    sky.addColorStop(0.55, "#112842");
    sky.addColorStop(0.88, "#1e3d57");
    sky.addColorStop(1, "#2a4e60");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, Math.min(h, horizonY + 4));

    // Ground Turf Gradient
    const turf = ctx.createLinearGradient(0, horizonY, 0, h);
    turf.addColorStop(0, "#10271d");
    turf.addColorStop(0.3, "#143524");
    turf.addColorStop(1, "#0d2418");
    ctx.fillStyle = turf;
    ctx.fillRect(0, horizonY, w, h - horizonY);

    // Subtle distant treeline silhouette along horizon
    if (state.cameraPreset !== "top") {
      ctx.fillStyle = "rgba(8, 22, 18, 0.72)";
      ctx.beginPath();
      ctx.moveTo(0, horizonY + 2);
      for (let x = 0; x <= w; x += 18) {
        const bump = 4 + Math.sin(x * 0.03) * 4 + Math.cos(x * 0.09) * 3;
        ctx.lineTo(x, horizonY - bump);
      }
      ctx.lineTo(w, horizonY + 2);
      ctx.closePath();
      ctx.fill();
    }

    // Draw Driving Range Grid, Mowed Stripes, Distance Arcs & Target Flags
    const stepUnit = state.units === "imperial" ? 50 / YARDS_PER_METER : 50; // 50 yd or 50 m
    const maxRangeM = 320;
    const fairwayHalfW = 42;

    // Alternating mowed grass bands
    for (let z = 0; z < maxRangeM; z += stepUnit * 0.5) {
      const z2 = z + stepUnit * 0.5;
      const idx = Math.round(z / (stepUnit * 0.5));
      if (idx % 2 !== 0) continue;
      const p1 = projectFn([-fairwayHalfW, 0, z]);
      const p2 = projectFn([fairwayHalfW, 0, z]);
      const p3 = projectFn([fairwayHalfW, 0, z2]);
      const p4 = projectFn([-fairwayHalfW, 0, z2]);
      if (p1 && p2 && p3 && p4) {
        ctx.fillStyle = "rgba(56, 229, 140, 0.045)";
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.lineTo(p3.x, p3.y);
        ctx.lineTo(p4.x, p4.y);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Lateral corridor lines (-20, 0, +20m)
    const corridorLines = [
      { x: 0, color: "rgba(255,255,255,0.22)", dash: [6, 6] },
      { x: -18, color: "rgba(255,255,255,0.08)", dash: [] },
      { x: 18, color: "rgba(255,255,255,0.08)", dash: [] },
    ];
    for (const line of corridorLines) {
      ctx.save();
      ctx.strokeStyle = line.color;
      ctx.lineWidth = line.x === 0 ? 1.2 : 1;
      ctx.setLineDash(line.dash);
      ctx.beginPath();
      let started = false;
      for (let z = 0; z <= maxRangeM; z += 10) {
        const p = projectFn([line.x, 0, z]);
        if (!p) continue;
        if (!started) {
          ctx.moveTo(p.x, p.y);
          started = true;
        } else {
          ctx.lineTo(p.x, p.y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Distance arcs & plaques every 50 yd / 50 m
    for (let ring = 1; ring <= 6; ring++) {
      const distM = ring * stepUnit;
      ctx.strokeStyle = "rgba(255,255,255,0.14)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      let started = false;
      for (let ang = -24; ang <= 24; ang += 3) {
        const rad = (ang * Math.PI) / 180;
        const p = projectFn([Math.sin(rad) * distM, 0, Math.cos(rad) * distM]);
        if (!p) continue;
        if (!started) {
          ctx.moveTo(p.x, p.y);
          started = true;
        } else {
          ctx.lineTo(p.x, p.y);
        }
      }
      ctx.stroke();

      // Yardage label & small flagstick on target line
      const flagBase = projectFn([0, 0, distM]);
      const flagTop = projectFn([0, 3.2, distM]);
      if (flagBase && flagTop && flagBase.x > -40 && flagBase.x < w + 40) {
        // Subtle green oval
        const gRx = Math.max(4, Math.min(26, flagBase.scale * 4.2));
        ctx.fillStyle = "rgba(56, 229, 140, 0.16)";
        ctx.beginPath();
        ctx.ellipse(flagBase.x, flagBase.y, gRx, gRx * 0.34, 0, 0, Math.PI * 2);
        ctx.fill();

        // Flagstick
        ctx.strokeStyle = "rgba(255,255,255,0.45)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(flagBase.x, flagBase.y);
        ctx.lineTo(flagTop.x, flagTop.y);
        ctx.stroke();

        // Pennant
        ctx.fillStyle = ring % 2 === 0 ? "#f59e0b" : "#ef4444";
        ctx.beginPath();
        ctx.moveTo(flagTop.x, flagTop.y);
        ctx.lineTo(flagTop.x + 8, flagTop.y + 3);
        ctx.lineTo(flagTop.x, flagTop.y + 6);
        ctx.closePath();
        ctx.fill();

        // Distance text
        const label = `${ring * 50}${state.units === "imperial" ? "yd" : "m"}`;
        ctx.fillStyle = "rgba(226, 232, 240, 0.72)";
        ctx.font = "600 10px -apple-system, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(label, flagBase.x + gRx + 4, flagBase.y + 3);
      }
    }

    // Tee mat indicator at (0, 0, 0)
    const teeP = projectFn([0, 0, 0]);
    if (teeP) {
      ctx.fillStyle = "rgba(255,255,255,0.65)";
      ctx.beginPath();
      ctx.arc(teeP.x, teeP.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }

    // Render each visible shot (non-primary first so primary sits on top)
    const ordered = [...visible].sort((a, b) =>
      a.id === state.selectedId ? 1 : b.id === state.selectedId ? -1 : 0
    );

    for (const rec of ordered) {
      drawShotArc3D(ctx, projectFn, rec, t, rec.id === state.selectedId);
    }

    // Update live TV Corner Bug
    updateTVBug(primary, t);
  }

  function drawShotArc3D(ctx, projectFn, rec, t, isPrimary) {
    const flight = rec.flight;
    if (!flight || !flight.points || flight.points.length < 2) return;

    const color = rec._color || "#38e58c";
    const pts = flight.points;
    const roll = flight.rollout_points || [];
    const m = flight.metrics;

    // Collect points up to current playback time t
    const activePts = [];
    for (const p of pts) {
      if (p.t_s <= t) activePts.push(p);
      else break;
    }
    const flightEndT = pts[pts.length - 1].t_s;
    if (t > 0 && t < flightEndT) {
      activePts.push(samplePointAtTime(flight, t));
    }
    if (activePts.length === 0) activePts.push(pts[0]);

    // 1. Ground Shadow Path (y = 0)
    const shadowScreen = activePts.map((p) => projectFn([p.x_m, 0, p.z_m])).filter(Boolean);
    if (shadowScreen.length >= 2) {
      ctx.save();
      ctx.strokeStyle = isPrimary ? "rgba(0, 0, 0, 0.42)" : "rgba(0, 0, 0, 0.22)";
      ctx.lineWidth = isPrimary ? 3.5 : 2;
      ctx.beginPath();
      ctx.moveTo(shadowScreen[0].x, shadowScreen[0].y);
      for (let i = 1; i < shadowScreen.length; i++) {
        ctx.lineTo(shadowScreen[i].x, shadowScreen[i].y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 2. Rollout dashed trail (once past carry landing)
    if (t > flightEndT && roll.length > 0) {
      const activeRoll = [pts[pts.length - 1]];
      for (const p of roll) {
        if (p.t_s <= t) activeRoll.push(p);
        else break;
      }
      if (t < roll[roll.length - 1].t_s) {
        activeRoll.push(samplePointAtTime(flight, t));
      }
      const rollScreen = activeRoll.map((p) => projectFn([p.x_m, p.y_m, p.z_m])).filter(Boolean);
      if (rollScreen.length >= 2) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.globalAlpha = isPrimary ? 0.65 : 0.35;
        ctx.lineWidth = isPrimary ? 2.2 : 1.5;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.moveTo(rollScreen[0].x, rollScreen[0].y);
        for (let i = 1; i < rollScreen.length; i++) {
          ctx.lineTo(rollScreen[i].x, rollScreen[i].y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3. Glowing Broadcast Tracer Ribbon
    const arcScreen = activePts.map((p) => projectFn([p.x_m, p.y_m, p.z_m])).filter(Boolean);

    if (arcScreen.length >= 2) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Outer broadcast bloom
      ctx.strokeStyle = color;
      ctx.globalAlpha = isPrimary ? 0.28 : 0.14;
      ctx.shadowColor = color;
      ctx.shadowBlur = isPrimary ? 18 : 8;
      ctx.lineWidth = isPrimary ? 10 : 5;
      ctx.beginPath();
      ctx.moveTo(arcScreen[0].x, arcScreen[0].y);
      for (let i = 1; i < arcScreen.length; i++) {
        ctx.lineTo(arcScreen[i].x, arcScreen[i].y);
      }
      ctx.stroke();

      // Main vivid tracer line
      ctx.shadowBlur = isPrimary ? 8 : 0;
      ctx.globalAlpha = isPrimary ? 0.96 : 0.55;
      ctx.lineWidth = isPrimary ? 4.0 : 2.1;
      ctx.beginPath();
      ctx.moveTo(arcScreen[0].x, arcScreen[0].y);
      for (let i = 1; i < arcScreen.length; i++) {
        ctx.lineTo(arcScreen[i].x, arcScreen[i].y);
      }
      ctx.stroke();

      // Bright white hot inner core (primary shot)
      if (isPrimary) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "rgba(255,255,255,0.86)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(arcScreen[0].x, arcScreen[0].y);
        for (let i = 1; i < arcScreen.length; i++) {
          ctx.lineTo(arcScreen[i].x, arcScreen[i].y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Apex Callout Pin (primary shot, once ball passes apex)
    if (isPrimary && t >= m.apex_t_s && m.apex_m > 1.0) {
      const apexPt = samplePointAtTime(flight, m.apex_t_s);
      const ap = projectFn([apexPt.x_m, apexPt.y_m, apexPt.z_m]);
      const ag = projectFn([apexPt.x_m, 0, apexPt.z_m]);
      if (ap && ag) {
        ctx.save();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
        ctx.setLineDash([3, 4]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ap.x, ap.y);
        ctx.lineTo(ag.x, ag.y);
        ctx.stroke();
        ctx.setLineDash([]);

        drawCalloutPill(ctx, ap.x, ap.y - 16, `APEX ${fmtHeightShort(m.apex_m)}`, "#38bdf8");
        ctx.restore();
      }
    }

    // 5. Carry Landing Bullseye & Callout (once landed)
    const landPt = pts[pts.length - 1];
    if (t >= flightEndT - 0.01) {
      const lp = projectFn([landPt.x_m, 0, landPt.z_m]);
      if (lp) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = isPrimary ? 2 : 1.3;
        ctx.beginPath();
        ctx.ellipse(lp.x, lp.y, isPrimary ? 9 : 6, isPrimary ? 3.8 : 2.5, 0, 0, Math.PI * 2);
        ctx.stroke();

        if (isPrimary) {
          drawCalloutPill(
            ctx,
            lp.x,
            lp.y - 18,
            `${fmtDist(m.carry_m, 1)} · ${fmtOffline(m.offline_m)}`,
            color
          );
        }
        ctx.restore();
      }
    }

    // 6. Live Animated Golf Ball
    const curPt = samplePointAtTime(flight, t);
    const bp = projectFn([curPt.x_m, curPt.y_m, curPt.z_m]);
    if (bp) {
      const r = isPrimary ? Math.max(3.6, Math.min(7.5, bp.scale * 0.14)) : 3.2;
      ctx.save();
      ctx.shadowColor = "#ffffff";
      ctx.shadowBlur = isPrimary ? 12 : 4;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawCalloutPill(ctx, x, y, text, accentColor) {
    ctx.font = "700 10.5px -apple-system, sans-serif";
    const padX = 7;
    const tw = ctx.measureText(text).width;
    const bw = tw + padX * 2;
    const bh = 20;
    const bx = x - bw / 2;
    const by = y - bh / 2;

    ctx.fillStyle = "rgba(8, 13, 22, 0.86)";
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 1.1;
    roundRect(ctx, bx, by, bw, bh, 5);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, y + 0.5);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function updateTVBug(primary, t) {
    if (!primary || !primary.flight) {
      $("tv-shot-name").textContent = "No shot selected";
      $("tv-carry").textContent = "—";
      $("tv-height").textContent = "—";
      $("tv-speed").textContent = "—";
      $("tv-time").textContent = "0.00s";
      return;
    }
    const pt = samplePointAtTime(primary.flight, t);
    const curDist = Math.hypot(pt.x_m, pt.z_m);
    const flightTime = primary.flight.metrics.flight_time_s;
    const displayCarry = t >= flightTime ? primary.flight.metrics.carry_m : curDist;

    $("tv-shot-name").textContent = primary.label;
    $("tv-swatch").style.background = primary._color;
    $("tv-swatch").style.boxShadow = `0 0 8px ${primary._color}`;
    $("tv-carry").textContent = fmtDist(displayCarry, 1);
    $("tv-height").textContent = fmtHeightShort(pt.y_m);
    $("tv-speed").textContent = fmtSpeed(pt.speed_mps);
    $("tv-time").textContent = `${Math.min(t, flightTime).toFixed(2)}s`;
  }

  // Synced 2D Side Elevation Canvas
  function drawSideProfile() {
    const { ctx, w, h } = syncCanvasSize(sideCanvas);
    ctx.clearRect(0, 0, w, h);

    const visible = getVisibleShots();
    if (visible.length === 0) return;

    let maxZ = 40;
    let maxY = 12;
    for (const r of visible) {
      const m = r.flight?.metrics;
      if (m) {
        maxZ = Math.max(maxZ, (m.total_m || m.carry_m) * 1.12);
        maxY = Math.max(maxY, m.apex_m * 1.28);
      }
    }

    const pad = { l: 38, r: 16, t: 16, b: 24 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const toX = (z) => pad.l + (z / maxZ) * pw;
    const toY = (y) => pad.t + ph - (y / maxY) * ph;

    // Gridlines
    ctx.strokeStyle = "rgba(148,163,184,0.12)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "rgba(148,163,184,0.7)";
    ctx.font = "10px ui-monospace, monospace";

    for (let i = 0; i <= 3; i++) {
      const ym = (maxY * i) / 3;
      const py = toY(ym);
      ctx.beginPath();
      ctx.moveTo(pad.l, py);
      ctx.lineTo(w - pad.r, py);
      ctx.stroke();
      ctx.textAlign = "right";
      const val = state.units === "imperial" ? `${(ym * YARDS_PER_METER).toFixed(0)}y` : `${ym.toFixed(0)}m`;
      ctx.fillText(val, pad.l - 5, py + 3);
    }

    for (let i = 0; i <= 4; i++) {
      const zm = (maxZ * i) / 4;
      const px = toX(zm);
      ctx.beginPath();
      ctx.moveTo(px, pad.t);
      ctx.lineTo(px, pad.t + ph);
      ctx.stroke();
      ctx.textAlign = "center";
      const val = state.units === "imperial" ? `${(zm * YARDS_PER_METER).toFixed(0)}` : `${zm.toFixed(0)}`;
      ctx.fillText(val, px, h - 7);
    }

    // Trajectories
    const t = state.playback.t;
    for (const rec of visible) {
      const isPrimary = rec.id === state.selectedId;
      const pts = rec.flight?.points || [];
      if (pts.length < 2) continue;

      ctx.save();
      ctx.strokeStyle = rec._color;
      ctx.globalAlpha = isPrimary ? 0.95 : 0.45;
      ctx.lineWidth = isPrimary ? 2.4 : 1.5;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const px = toX(p.z_m);
        const py = toY(p.y_m);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      // Current ball position marker
      const cur = samplePointAtTime(rec.flight, t);
      ctx.fillStyle = "#fff";
      ctx.globalAlpha = isPrimary ? 1 : 0.6;
      ctx.beginPath();
      ctx.arc(toX(cur.z_m), toY(cur.y_m), isPrimary ? 4 : 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const primary = getSelectedShot();
    if (primary?.flight) {
      const m = primary.flight.metrics;
      $("side-meta").textContent = `Apex ${fmtHeightShort(m.apex_m)} · Land ${m.landing_angle_deg.toFixed(1)}°`;
    }
  }

  // Synced 2D Top-Down Dispersion Canvas
  function drawTopDown() {
    const { ctx, w, h } = syncCanvasSize(topCanvas);
    ctx.clearRect(0, 0, w, h);

    const visible = getVisibleShots();
    if (visible.length === 0) return;

    let maxZ = 40;
    let maxAbsX = 12;
    for (const r of visible) {
      const pts = r.flight?.points || [];
      for (const p of pts) {
        maxZ = Math.max(maxZ, p.z_m * 1.12);
        maxAbsX = Math.max(maxAbsX, Math.abs(p.x_m) * 1.35);
      }
    }

    const pad = { l: 38, r: 16, t: 14, b: 24 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const toX = (z) => pad.l + (z / maxZ) * pw;
    const toY = (x) => pad.t + ph * 0.5 + (x / maxAbsX) * (ph * 0.46); // +Right is down, -Left is up

    // Target centerline
    const cy = toY(0);
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.l, cy);
    ctx.lineTo(w - pad.r, cy);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = "rgba(148,163,184,0.7)";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText("L", pad.l - 8, pad.t + 10);
    ctx.fillText("0", pad.l - 8, cy + 3);
    ctx.fillText("R", pad.l - 8, pad.t + ph - 2);

    // Distance ticks
    for (let i = 0; i <= 4; i++) {
      const zm = (maxZ * i) / 4;
      const px = toX(zm);
      ctx.strokeStyle = "rgba(148,163,184,0.1)";
      ctx.beginPath();
      ctx.moveTo(px, pad.t);
      ctx.lineTo(px, pad.t + ph);
      ctx.stroke();
      ctx.textAlign = "center";
      const val = state.units === "imperial" ? `${(zm * YARDS_PER_METER).toFixed(0)}` : `${zm.toFixed(0)}`;
      ctx.fillText(val, px, h - 7);
    }

    const t = state.playback.t;
    for (const rec of visible) {
      const isPrimary = rec.id === state.selectedId;
      const pts = rec.flight?.points || [];
      if (pts.length < 2) continue;

      ctx.save();
      ctx.strokeStyle = rec._color;
      ctx.globalAlpha = isPrimary ? 0.95 : 0.45;
      ctx.lineWidth = isPrimary ? 2.4 : 1.5;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const px = toX(p.z_m);
        const py = toY(p.x_m);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      // Carry landing dot
      const land = pts[pts.length - 1];
      ctx.fillStyle = rec._color;
      ctx.beginPath();
      ctx.arc(toX(land.z_m), toY(land.x_m), isPrimary ? 4 : 3, 0, Math.PI * 2);
      ctx.fill();

      // Animated ball marker
      const cur = samplePointAtTime(rec.flight, t);
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.arc(toX(cur.z_m), toY(cur.x_m), isPrimary ? 3.5 : 2.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const primary = getSelectedShot();
    if (primary?.flight) {
      const m = primary.flight.metrics;
      $("top-meta").textContent = `Offline ${fmtOffline(m.offline_m)}`;
    }
  }

  function updateTimeControls() {
    const maxT = getMaxEndTime(getVisibleShots());
    const frac = maxT > 0 ? Math.min(1, Math.max(0, state.playback.t / maxT)) : 0;
    $("time-scrubber").value = String(Math.round(frac * 1000));
    $("time-readout").textContent = `${state.playback.t.toFixed(2)}s / ${maxT.toFixed(2)}s`;
  }

  function updateUI() {
    updateTelemetryUI();
    updateTimeControls();
    drawMain3D();
    drawSideProfile();
    drawTopDown();
  }

  // Animation loop
  function tick(now) {
    let needMainRedraw = state.ar.mode === "camera" || state.ar.mode === "video";
    if (state.playback.playing) {
      const dt = Math.min(0.05, (now - state.playback.lastFrameTs) / 1000);
      state.playback.lastFrameTs = now;
      const maxT = getMaxEndTime(getVisibleShots());
      state.playback.t += dt * state.playback.speed;
      if (state.playback.t >= maxT) {
        state.playback.t = maxT;
        state.playback.playing = false;
        updatePlayButton();
      }
      updateTimeControls();
      needMainRedraw = true;
      drawSideProfile();
      drawTopDown();
    }
    if (needMainRedraw) {
      drawMain3D();
    }
    requestAnimationFrame(tick);
  }

  // Wire up UI event listeners
  function bindEvents() {
    // Freeze & highlight the locked ball's exact spot when empty green turf replaces the ball
    state.ar.tracker.onLaunch = (launchAnchor) => {
      if (!isARActive() || !launchAnchor) return;
      state.ar.pendingLaunchAnchor = { ...launchAnchor, ts: performance.now() };
      drawMain3D();
    };

    // Garmin R10 Bluetooth connect popover
    $("btn-ble-toggle").addEventListener("click", (e) => {
      e.stopPropagation();
      $("ble-popover").classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      const pop = $("ble-popover");
      if (!pop.classList.contains("hidden") && !e.target.closest(".ble-menu-wrap")) {
        pop.classList.add("hidden");
      }
    });
    $("btn-ble-autoconnect").addEventListener("click", () => bleConnect(null));
    $("btn-ble-scan").addEventListener("click", bleScan);
    $("btn-ble-disconnect").addEventListener("click", bleDisconnect);

    // Camera presets
    $("camera-presets").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cam]");
      if (!btn) return;
      state.cameraPreset = btn.dataset.cam;
      state.camera.yaw = 0;
      state.camera.pitch = 0;
      state.camera.zoom = 1.0;
      for (const b of $("camera-presets").querySelectorAll("button")) {
        b.classList.toggle("active", b === btn);
      }
      updateUI();
    });

    // Units toggle
    $("unit-toggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-unit]");
      if (!btn) return;
      state.units = btn.dataset.unit;
      for (const b of $("unit-toggle").querySelectorAll("button")) {
        b.classList.toggle("active", b === btn);
      }
      updateSandboxLabels();
      renderShotLists();
      updateUI();
    });

    // Compare All toggle
    $("btn-compare").addEventListener("click", () => {
      state.compareAll = !state.compareAll;
      $("btn-compare").classList.toggle("active", state.compareAll);
      updateUI();
    });

    // File upload
    $("shot-file-input").addEventListener("change", (e) => {
      if (e.target.files?.length) {
        handleFileUpload(e.target.files);
        e.target.value = "";
      }
    });

    // Drag and drop on left dropzone
    const dz = $("dropzone");
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer?.files?.length) handleFileUpload(e.dataTransfer.files);
    });

    // Live AR Camera toggle (topbar + Env/AR pane)
    const toggleCamera = () => {
      if (state.ar.mode === "camera") {
        stopARSource();
      } else {
        startARCamera($("ar-camera-select").value || "");
      }
    };
    $("btn-ar-camera").addEventListener("click", toggleCamera);
    $("btn-ar-start-pane").addEventListener("click", toggleCamera);

    // Camera device selector & quick switch button
    $("ar-camera-select").addEventListener("change", (e) => {
      state.ar.deviceId = e.target.value;
      if (state.ar.mode === "camera") {
        startARCamera(state.ar.deviceId);
      }
    });

    $("btn-ar-switch-cam").addEventListener("click", () => {
      if (state.ar.devices.length < 2) return;
      const idx = state.ar.devices.findIndex((d) => d.deviceId === state.ar.deviceId);
      const next = state.ar.devices[(idx + 1) % state.ar.devices.length];
      state.ar.deviceId = next.deviceId;
      $("ar-camera-select").value = next.deviceId;
      startARCamera(next.deviceId);
    });

    // Fullscreen AR toggle (ideal for phone camera)
    $("btn-ar-fullscreen").addEventListener("click", () => {
      const card = $("main-canvas-card");
      card.classList.toggle("ar-fullscreen");
      $("btn-ar-fullscreen").textContent = card.classList.contains("ar-fullscreen")
        ? "Exit Full"
        : "Fullscreen";
      drawMain3D();
    });

    // Reset tap ROI to full-frame CV auto-scan
    const resetAutoScan = () => {
      state.ar.tracker.clearAnchor();
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    };
    $("btn-cv-autoscan").addEventListener("click", resetAutoScan);
    $("btn-ar-autoscan-pane").addEventListener("click", resetAutoScan);

    // Swing Video AR backdrop with live CV
    $("bg-video-input").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      startARVideoFile(file);
      e.target.value = "";
    });

    // Range Photo AR backdrop with CV ball detection
    $("bg-image-input").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      stopARSource();
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        state.bgImage = img;
        state.ar.mode = "photo";
        state.ar.photoDirty = true;
        state.ar.tracker.clearAnchor();
        updateARChrome();
        updateUI();
      };
      img.src = url;
      e.target.value = "";
    });

    $("btn-clear-bg").addEventListener("click", stopARSource);

    // Playback controls
    $("btn-play").addEventListener("click", togglePlayback);
    $("btn-replay").addEventListener("click", restartPlayback);

    $("time-scrubber").addEventListener("input", (e) => {
      const maxT = getMaxEndTime(getVisibleShots());
      state.playback.playing = false;
      updatePlayButton();
      state.playback.t = (Number(e.target.value) / 1000) * maxT;
      updateTimeControls();
      drawMain3D();
      drawSideProfile();
      drawTopDown();
    });

    $("speed-controls").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-speed]");
      if (!btn) return;
      state.playback.speed = Number(btn.dataset.speed);
      for (const b of $("speed-controls").querySelectorAll("button")) {
        b.classList.toggle("active", b === btn);
      }
    });

    // Right sidebar tabs
    $("right-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-tab]");
      if (!btn) return;
      const tab = btn.dataset.tab;
      for (const b of $("right-tabs").querySelectorAll("button")) {
        b.classList.toggle("active", b === btn);
      }
      for (const pane of document.querySelectorAll(".tab-pane")) {
        pane.classList.toggle("active", pane.id === `tab-${tab}`);
      }
    });

    // Sandbox sliders (live backend RK4 re-simulation)
    const sandboxInputs = ["s-speed", "s-launch", "s-dir", "s-spin", "s-axis"];
    for (const id of sandboxInputs) {
      $(id).addEventListener("input", () => {
        updateSandboxLabels();
        const rec = getSelectedShot();
        if (!rec) return;
        rec.shot.ball = {
          ...(rec.shot.ball || {}),
          speed_mps: Number($("s-speed").value),
          launch_angle_deg: Number($("s-launch").value),
          launch_direction_deg: Number($("s-dir").value),
          total_spin_rpm: Number($("s-spin").value),
          spin_axis_deg: Number($("s-axis").value),
        };
        clearTimeout(state.simDebounce);
        state.simDebounce = setTimeout(async () => {
          await resimulateShot(rec);
          state.playback.t = getShotEndTime(rec);
          renderShotLists();
          updateUI();
        }, 40);
      });
    }

    $("btn-reset-sandbox").addEventListener("click", async () => {
      const rec = getSelectedShot();
      if (!rec) return;
      const orig = state.originals.get(rec.id);
      if (!orig) return;
      rec.shot = JSON.parse(JSON.stringify(orig));
      syncSandboxSliders(rec);
      await resimulateShot(rec);
      restartPlayback();
      renderShotLists();
    });

    // Environment & Sign Calibration controls
    const envChanged = () => {
      state.env.wind_speed_mps = Number($("e-wind-speed").value);
      state.env.wind_direction_deg = Number($("e-wind-dir").value);
      state.env.altitude_m = Number($("e-alt").value);
      state.env.temperature_c = Number($("e-temp").value);
      state.env.flip_launch_direction = $("cal-flip-dir").checked;
      state.env.flip_spin_axis = $("cal-flip-axis").checked;

      $("v-wind-speed").textContent = fmtSpeed(state.env.wind_speed_mps);
      $("v-wind-dir").textContent = fmtWindDir(state.env.wind_direction_deg);
      $("v-alt").textContent = `${state.env.altitude_m} m`;
      $("v-temp").textContent = `${state.env.temperature_c} °C`;

      clearTimeout(state.simDebounce);
      state.simDebounce = setTimeout(resimulateAllVisible, 60);
    };

    for (const id of ["e-wind-speed", "e-wind-dir", "e-alt", "e-temp", "cal-flip-dir", "cal-flip-axis"]) {
      $(id).addEventListener("input", envChanged);
      $(id).addEventListener("change", envChanged);
    }

    // CV & AR Calibration Controls
    $("ar-ball-color").addEventListener("change", (e) => {
      state.ar.tracker.ballColor = e.target.value;
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    });
    $("cv-luma").addEventListener("input", (e) => {
      state.ar.tracker.minLuma = Number(e.target.value);
      $("v-cv-luma").textContent = e.target.value;
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    });
    $("cv-require-green").addEventListener("change", (e) => {
      state.ar.tracker.requireGreen = e.target.checked;
      state.ar.tracker.clearAnchor();
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    });
    $("cv-green-strict").addEventListener("input", (e) => {
      state.ar.tracker.greenStrictness = Number(e.target.value) / 100;
      $("v-cv-green-strict").textContent = `${e.target.value}%`;
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    });
    const setGreenOverlay = (enabled) => {
      state.ar.tracker.showGreenOverlay = enabled;
      $("cv-show-green").checked = enabled;
      $("btn-cv-green-mask").style.borderColor = enabled ? "var(--accent)" : "";
      $("btn-cv-green-mask").style.color = enabled ? "var(--accent)" : "";
      if (state.ar.mode === "photo") state.ar.photoDirty = true;
      drawMain3D();
    };
    $("cv-show-green").addEventListener("change", (e) => setGreenOverlay(e.target.checked));
    $("btn-cv-green-mask").addEventListener("click", () =>
      setGreenOverlay(!state.ar.tracker.showGreenOverlay)
    );
    $("ar-depth-mode").addEventListener("change", (e) => {
      state.ar.depthMode = e.target.value;
      drawMain3D();
    });
    $("ar-manual-depth").addEventListener("input", (e) => {
      state.ar.manualDepthM = Number(e.target.value);
      $("v-ar-manual-depth").textContent = `${state.ar.manualDepthM.toFixed(1)} m`;
      drawMain3D();
    });
    $("ar-yaw").addEventListener("input", (e) => {
      state.ar.yawDeg = Number(e.target.value);
      $("v-ar-yaw").textContent = `${state.ar.yawDeg.toFixed(1)}°`;
      drawMain3D();
    });
    $("ar-pitch").addEventListener("input", (e) => {
      state.ar.pitchDeg = Number(e.target.value);
      $("v-ar-pitch").textContent = `${state.ar.pitchDeg.toFixed(1)}°`;
      drawMain3D();
    });
    $("ar-roll").addEventListener("input", (e) => {
      state.ar.rollDeg = Number(e.target.value);
      $("v-ar-roll").textContent = `${state.ar.rollDeg.toFixed(1)}°`;
      drawMain3D();
    });
    $("ar-show-guides").addEventListener("change", (e) => {
      state.ar.showGuides = e.target.checked;
      drawMain3D();
    });

    // Camera / AR alignment sliders
    $("c-height").addEventListener("input", (e) => {
      state.camera.height = Number(e.target.value);
      $("v-cam-height").textContent = `${state.camera.height.toFixed(2)} m`;
      drawMain3D();
    });
    $("c-fov").addEventListener("input", (e) => {
      state.camera.fov = Number(e.target.value);
      $("v-cam-fov").textContent = `${state.camera.fov}°`;
      drawMain3D();
    });
    $("c-bg-opacity").addEventListener("input", (e) => {
      state.bgOpacity = Number(e.target.value) / 100;
      $("v-bg-opacity").textContent = `${e.target.value}%`;
      drawMain3D();
    });

    // Canvas pointer orbit (3D mode) OR tap-to-CV-lock + drag-to-align (AR mode)
    let dragging = false;
    let movedDist = 0;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;

    tracerCanvas.addEventListener("pointerdown", (e) => {
      dragging = true;
      movedDist = 0;
      startX = lastX = e.clientX;
      startY = lastY = e.clientY;
      tracerCanvas.setPointerCapture?.(e.pointerId);
    });
    tracerCanvas.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      movedDist += Math.hypot(dx, dy);

      if (isARActive()) {
        if (movedDist > 5) {
          state.ar.yawDeg = Math.max(-45, Math.min(45, state.ar.yawDeg - dx * 0.14));
          state.ar.pitchDeg = Math.max(-15, Math.min(35, state.ar.pitchDeg + dy * 0.12));
          $("ar-yaw").value = String(state.ar.yawDeg);
          $("v-ar-yaw").textContent = `${state.ar.yawDeg.toFixed(1)}°`;
          $("ar-pitch").value = String(state.ar.pitchDeg);
          $("v-ar-pitch").textContent = `${state.ar.pitchDeg.toFixed(1)}°`;
          drawMain3D();
        }
      } else {
        state.camera.yaw = Math.max(-1.3, Math.min(1.3, state.camera.yaw + dx * 0.005));
        state.camera.pitch = Math.max(-0.5, Math.min(0.6, state.camera.pitch + dy * 0.004));
        drawMain3D();
      }
    });
    tracerCanvas.addEventListener("pointerup", (e) => {
      if (!dragging) return;
      dragging = false;
      // Short click/tap in AR mode sets CV focus ROI & anchor right onto the golf ball!
      if (isARActive() && movedDist < 7) {
        const rect = tracerCanvas.getBoundingClientRect();
        const uNorm = (e.clientX - rect.left) / Math.max(1, rect.width);
        const vNorm = (e.clientY - rect.top) / Math.max(1, rect.height);
        state.ar.tracker.setTapTarget(uNorm, vNorm);
        if (state.ar.mode === "photo") {
          state.ar.photoDirty = true;
          state.ar.previewAnchor = null;
        }
        drawMain3D();
      }
    });
    tracerCanvas.addEventListener("pointercancel", () => {
      dragging = false;
    });
    tracerCanvas.addEventListener("dblclick", () => {
      if (isARActive()) resetAutoScan();
    });
    tracerCanvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (isARActive()) {
          state.camera.fov = Math.max(30, Math.min(85, state.camera.fov + (e.deltaY > 0 ? 1 : -1)));
          $("c-fov").value = String(state.camera.fov);
          $("v-cam-fov").textContent = `${state.camera.fov}°`;
        } else {
          const factor = e.deltaY > 0 ? 0.92 : 1.08;
          state.camera.zoom = Math.max(0.45, Math.min(2.6, state.camera.zoom * factor));
        }
        drawMain3D();
      },
      { passive: false }
    );

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlayback();
      } else if (e.key === "r" || e.key === "R") {
        restartPlayback();
      }
    });

    window.addEventListener("resize", () => {
      drawMain3D();
      drawSideProfile();
      drawTopDown();
    });
  }

  // Bootstrap
  bindEvents();
  loadInitialShots()
    .then(() => connectLiveStream())
    .catch((err) => {
      console.error("Failed to load shots:", err);
    });
  requestAnimationFrame(tick);
})();
