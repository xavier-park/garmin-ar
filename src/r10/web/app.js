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
      height: 1.6,
      fov: 54,
      zoom: 1.0,
    },
    bgImage: null,
    bgOpacity: 0.85,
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
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const tracerCanvas = $("tracer-canvas");
  const sideCanvas = $("side-canvas");
  const topCanvas = $("top-canvas");
  const clubCanvas = $("club-canvas");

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

  // API Calls
  function updateLiveStatus(status) {
    const pill = $("live-pill");
    const text = $("live-pill-text");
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

  function connectLiveStream() {
    if (typeof EventSource === "undefined") return;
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
        const raw = JSON.parse(ev.data);
        if (state.shots.some((s) => s.id === raw.id)) return;
        const [prepared] = prepareRecords([raw], state.shots.length, true);
        if (hasCustomEnvironment()) {
          await resimulateShot(prepared);
        }
        state.shots.unshift(prepared);
        renderShotLists();
        selectShot(prepared.id, true);
      } catch (err) {
        console.error("Failed to process live shot event:", err);
      }
    });
  }

  async function loadInitialShots() {
    const res = await fetch("/api/shots");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.shots = prepareRecords(data.shots || [], 0, true);
    state.presets = prepareRecords(data.presets || [], state.shots.length, false);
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
  function selectShot(id, autoPlay = false) {
    state.selectedId = id;
    const rec = getSelectedShot();
    if (rec) {
      rec._visible = true;
      syncSandboxSliders(rec);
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

  // Render Main 3D Broadcast Driving Range & Shot Tracer
  function drawMain3D() {
    const { ctx, w, h } = syncCanvasSize(tracerCanvas);
    const visible = getVisibleShots();
    const primary = getSelectedShot();
    const t = state.playback.t;

    const cam = computeCamera(visible, primary, t);

    // Compute horizon line Y
    const horizonPt = project([cam.pos[0] + cam.forward[0] * 1000, 0, cam.pos[2] + cam.forward[2] * 1000], cam, w, h);
    const horizonY = horizonPt ? Math.max(0, Math.min(h, horizonPt.y)) : h * 0.44;

    if (state.bgImage) {
      // Draw user driving range photo backdrop
      ctx.fillStyle = "#060a10";
      ctx.fillRect(0, 0, w, h);
      const img = state.bgImage;
      const scale = Math.max(w / img.width, h / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.save();
      ctx.globalAlpha = state.bgOpacity;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      ctx.restore();
    } else {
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
    }

    // Draw Driving Range Grid, Mowed Stripes, Distance Arcs & Target Flags
    const stepUnit = state.units === "imperial" ? 50 / YARDS_PER_METER : 50; // 50 yd or 50 m
    const maxRangeM = 320;
    const fairwayHalfW = 42;

    // Alternating mowed grass bands (only when no photo backdrop)
    if (!state.bgImage) {
      for (let z = 0; z < maxRangeM; z += stepUnit * 0.5) {
        const z2 = z + stepUnit * 0.5;
        const idx = Math.round(z / (stepUnit * 0.5));
        if (idx % 2 !== 0) continue;
        const p1 = project([-fairwayHalfW, 0, z], cam, w, h);
        const p2 = project([fairwayHalfW, 0, z], cam, w, h);
        const p3 = project([fairwayHalfW, 0, z2], cam, w, h);
        const p4 = project([-fairwayHalfW, 0, z2], cam, w, h);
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
        const p = project([line.x, 0, z], cam, w, h);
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
        const p = project([Math.sin(rad) * distM, 0, Math.cos(rad) * distM], cam, w, h);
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
      const flagBase = project([0, 0, distM], cam, w, h);
      const flagTop = project([0, 3.2, distM], cam, w, h);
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
    const teeP = project([0, 0, 0], cam, w, h);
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
      drawShotArc3D(ctx, cam, w, h, rec, t, rec.id === state.selectedId);
    }

    // Update live TV Corner Bug
    updateTVBug(primary, t);
  }

  function drawShotArc3D(ctx, cam, w, h, rec, t, isPrimary) {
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
    const shadowScreen = activePts
      .map((p) => project([p.x_m, 0, p.z_m], cam, w, h))
      .filter(Boolean);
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
      const rollScreen = activeRoll
        .map((p) => project([p.x_m, p.y_m, p.z_m], cam, w, h))
        .filter(Boolean);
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

    // 3. Glowing Broadcast Tracer Ribbon (segmented for perspective taper)
    const arcScreen = activePts
      .map((p) => project([p.x_m, p.y_m, p.z_m], cam, w, h))
      .filter(Boolean);

    if (arcScreen.length >= 2) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Outer broadcast bloom
      ctx.strokeStyle = color;
      ctx.globalAlpha = isPrimary ? 0.26 : 0.14;
      ctx.shadowColor = color;
      ctx.shadowBlur = isPrimary ? 18 : 8;
      ctx.lineWidth = isPrimary ? 9.5 : 5;
      ctx.beginPath();
      ctx.moveTo(arcScreen[0].x, arcScreen[0].y);
      for (let i = 1; i < arcScreen.length; i++) {
        ctx.lineTo(arcScreen[i].x, arcScreen[i].y);
      }
      ctx.stroke();

      // Main vivid tracer line
      ctx.shadowBlur = isPrimary ? 8 : 0;
      ctx.globalAlpha = isPrimary ? 0.95 : 0.55;
      ctx.lineWidth = isPrimary ? 3.8 : 2.1;
      ctx.beginPath();
      ctx.moveTo(arcScreen[0].x, arcScreen[0].y);
      for (let i = 1; i < arcScreen.length; i++) {
        ctx.lineTo(arcScreen[i].x, arcScreen[i].y);
      }
      ctx.stroke();

      // Bright white hot inner core (primary shot)
      if (isPrimary) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "rgba(255,255,255,0.82)";
        ctx.lineWidth = 1.4;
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
      const ap = project([apexPt.x_m, apexPt.y_m, apexPt.z_m], cam, w, h);
      const ag = project([apexPt.x_m, 0, apexPt.z_m], cam, w, h);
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
      const lp = project([landPt.x_m, 0, landPt.z_m], cam, w, h);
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
    const bp = project([curPt.x_m, curPt.y_m, curPt.z_m], cam, w, h);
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
      drawMain3D();
      drawSideProfile();
      drawTopDown();
    }
    requestAnimationFrame(tick);
  }

  // Wire up UI event listeners
  function bindEvents() {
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

    // Range Photo AR backdrop
    $("bg-image-input").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        state.bgImage = img;
        $("btn-clear-bg").classList.remove("hidden");
        updateUI();
      };
      img.src = url;
      e.target.value = "";
    });

    $("btn-clear-bg").addEventListener("click", () => {
      state.bgImage = null;
      $("btn-clear-bg").classList.add("hidden");
      updateUI();
    });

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

    // Camera / AR alignment sliders
    $("c-height").addEventListener("input", (e) => {
      state.camera.height = Number(e.target.value);
      $("v-cam-height").textContent = `${state.camera.height.toFixed(1)} m`;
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

    // Canvas mouse orbit + wheel zoom
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    tracerCanvas.addEventListener("mousedown", (e) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      state.camera.yaw = Math.max(-1.3, Math.min(1.3, state.camera.yaw + dx * 0.005));
      state.camera.pitch = Math.max(-0.5, Math.min(0.6, state.camera.pitch + dy * 0.004));
      drawMain3D();
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
    });
    tracerCanvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.92 : 1.08;
        state.camera.zoom = Math.max(0.45, Math.min(2.6, state.camera.zoom * factor));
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
