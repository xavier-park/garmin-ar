(() => {
  "use strict";

  const BALL_RADIUS_M = 0.021335;
  const YARDS_PER_METER = 1.0936132983377078;

  const RING_ANGLES = Array.from({ length: 16 }, (_, k) => (Math.PI * 2 * k) / 16);
  const BELOW_ANGLES = [35, 55, 75, 90, 105, 125, 145].map((d) => (d * Math.PI) / 180);

  function isGreenTurfRGB(r, g, b, strictness) {
    if (g < 22) return false;
    const cmax = r > g ? (r > b ? r : b) : g > b ? g : b;
    const cmin = r < g ? (r < b ? r : b) : g < b ? g : b;
    if (cmax <= 0) return false;

    const s = Math.max(0, Math.min(1, strictness));
    const sat = (cmax - cmin) / cmax;
    if (sat < 0.10 + 0.14 * s) return false;

    const total = r + g + b;
    const exgRatio = (2 * g - r - b) / total;
    const minExg = 0.04 + 0.07 * s;

    // True green / emerald / indoor simulator mat
    if (g > r + 4 && g >= b + 3 && exgRatio >= minExg) return true;

    // Warm sunlit yellow-green grass (rejects bright yellow golf balls where r > g + 6)
    if (g >= r - 6 && g - b >= 22 && r - b >= 14 && exgRatio >= minExg * 0.75) return true;

    return false;
  }

  /**
   * Real-time browser CV golf ball detector + green-turf gating + tee-departure tracker.
   * Uses typed-array connected-component labeling, radial roundness, green surround/underneath
   * verification, and spatial-hysteresis lock stabilization.
   */
  class GolfBallTracker {
    constructor() {
      this.workCanvas = document.createElement("canvas");
      this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });
      this.greenCanvas = document.createElement("canvas");
      this.greenCtx = this.greenCanvas.getContext("2d");
      this.workWidth = 420;
      this.workHeight = 236;

      // Detection tuning
      this.ballColor = "white"; // "white" | "yellow"
      this.minLuma = 175;
      this.maxSaturation = 0.28;
      this.minRadiusPx = 3.0;
      this.maxRadiusPx = 38;
      this.requireGreen = true;
      this.greenStrictness = 0.5; // 0..1
      this.minGreenFraction = 0.35;
      this.showGreenOverlay = false;

      // Tracking state
      this.status = "idle"; // "idle" | "searching" | "locked" | "launched" | "manual"
      this.confidence = 0;
      this.greenSupport = 0;
      this.greenCoverage = 0;
      this.stableFrames = 0;
      this.missedFrames = 0;
      this.emptyGreenFrames = 0;
      this.lastDetectMs = 0;
      this.fps = 0;

      // Normalized [0..1] ball coordinates in display canvas space
      this.ball = null; // { u, v, rNorm, confidence, greenSupport }
      this._candidate = null; // pending spatial-hysteresis candidate before lock
      // Current live tee anchor (tracks current ball on green ready for NEXT shot)
      this.anchor = null; // { u, v, rNorm, source: "cv" | "manual" }
      // Pre-shot anchors frozen right before/at impact (never overwritten by next ball!)
      this.preShotAnchor = null; // captured on R10 recording/processing transition
      this.launchAnchor = null; // captured when locked ball optically disappears from tee
      this.history = []; // ring buffer of recent locked positions [{ ts, u, v, rNorm, source }]
      this._lastHistoryTs = 0;
      // Optional user tap ROI in normalized [0..1] coords
      this.tapRoi = null; // { u, v, halfW, halfH }

      // Scratch typed arrays (reused to avoid GC pressure at 30fps)
      this._luma = null;
      this._green = null;
      this._mask = null;
      this._visited = null;
      this._queue = null;
      this._edgeX = null;
      this._edgeY = null;
      this._bufSize = 0;

      this.onLaunch = null;
    }

    reset() {
      this.status = "searching";
      this.confidence = 0;
      this.greenSupport = 0;
      this.stableFrames = 0;
      this.missedFrames = 0;
      this.emptyGreenFrames = 0;
      this.ball = null;
      this._candidate = null;
      this.tapRoi = null;
    }

    clearAnchor() {
      this.anchor = null;
      this.preShotAnchor = null;
      this.launchAnchor = null;
      this.history = [];
      this.reset();
    }

    _recordHistory(anchor, now) {
      if (!anchor) return;
      if (now - this._lastHistoryTs < 50) return;
      this._lastHistoryTs = now;
      this.history.push({
        ts: now,
        u: anchor.u,
        v: anchor.v,
        rNorm: anchor.rNorm,
        source: anchor.source || "cv",
      });
      const cutoff = now - 8000;
      while (this.history.length > 0 && this.history[0].ts < cutoff) {
        this.history.shift();
      }
      if (this.history.length > 240) {
        this.history.shift();
      }
    }

    /**
     * Find the locked ball position closest to (now - lookbackMs) within maxAgeMs.
     */
    getHistoricalAnchor(lookbackMs = 1500, maxAgeMs = 6000, now = performance.now()) {
      const cutoff = now - maxAgeMs;
      const targetTs = now - lookbackMs;
      let best = null;
      let bestDiff = Infinity;
      for (let i = this.history.length - 1; i >= 0; i--) {
        const entry = this.history[i];
        if (entry.ts < cutoff) break;
        const diff = Math.abs(entry.ts - targetTs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = entry;
        }
      }
      return best ? { u: best.u, v: best.v, rNorm: best.rNorm, source: best.source } : null;
    }

    /**
     * Snapshot the ball's pre-shot position when R10 enters recording/processing.
     * Preserves an existing fresh recording snapshot so processing/new balls don't overwrite it.
     */
    capturePreShotAnchor(reason = "r10_recording", now = performance.now()) {
      if (
        reason !== "r10_recording" &&
        this.preShotAnchor &&
        now - this.preShotAnchor.ts <= 8000
      ) {
        return this.preShotAnchor;
      }

      let picked = null;
      if (this.status === "locked" && this.ball) {
        picked = { u: this.ball.u, v: this.ball.v, rNorm: this.ball.rNorm, source: "cv" };
      } else if (this.launchAnchor && now - this.launchAnchor.ts <= 4000) {
        picked = {
          u: this.launchAnchor.u,
          v: this.launchAnchor.v,
          rNorm: this.launchAnchor.rNorm,
          source: this.launchAnchor.source || "cv",
        };
      } else {
        picked = this.getHistoricalAnchor(400, 4000, now) || this.anchor;
      }

      if (picked) {
        this.preShotAnchor = {
          u: picked.u,
          v: picked.v,
          rNorm: picked.rNorm,
          source: "pre_shot",
          reason,
          ts: now,
        };
      }
      return this.preShotAnchor;
    }

    clearPendingPreShot() {
      this.preShotAnchor = null;
    }

    /**
     * Consume the best pre-shot tee anchor when a live R10 shot event arrives.
     * Priority:
     *   (1) launchAnchor — exact ball that was locked pre-shot AND physically launched/disappeared
     *   (2) preShotAnchor — locked ball snapshot taken when R10 entered recording/processing
     *   (3) historical locked position ~1.8s ago (before R10 processing latency)
     *   (4) current locked anchor fallback
     */
    consumePreShotAnchor(now = performance.now()) {
      let chosen = null;

      if (this.launchAnchor && now - this.launchAnchor.ts <= 12000) {
        chosen = { ...this.launchAnchor, source: "pre_shot" };
      } else if (this.preShotAnchor && now - this.preShotAnchor.ts <= 8000) {
        chosen = { ...this.preShotAnchor };
      } else {
        const hist = this.getHistoricalAnchor(1800, 5000, now);
        if (hist) {
          chosen = { ...hist, source: "pre_shot", reason: "history_lookback", ts: now };
        } else if (this.anchor) {
          chosen = { ...this.anchor, source: "pre_shot", reason: "current_anchor", ts: now };
        }
      }

      // Clear single-shot snapshots so the next swing records a fresh pre-shot position
      this.preShotAnchor = null;
      this.launchAnchor = null;
      return chosen;
    }

    setTapTarget(uNorm, vNorm) {
      const u = Math.max(0.02, Math.min(0.98, uNorm));
      const v = Math.max(0.02, Math.min(0.98, vNorm));
      this.tapRoi = { u, v, halfW: 0.12, halfH: 0.15 };
      this.anchor = { u, v, rNorm: 0.015, source: "manual" };
      this.ball = { u, v, rNorm: 0.015, confidence: 0.5, greenSupport: 0 };
      this._candidate = null;
      this.status = "manual";
      this.stableFrames = 0;
      this.missedFrames = 0;
      this._recordHistory(this.anchor, performance.now());
    }

    _ensureBuffers(size) {
      if (this._bufSize === size) return;
      this._luma = new Uint8Array(size);
      this._green = new Uint8Array(size);
      this._mask = new Uint8Array(size);
      this._visited = new Uint8Array(size);
      this._queue = new Int32Array(size);
      this._edgeX = new Int16Array(Math.min(size, 4096));
      this._edgeY = new Int16Array(Math.min(size, 4096));
      this._bufSize = size;
    }

    /**
     * Draw a source <video> or <img> using object-fit: cover mapping into the
     * working canvas (matching the display canvas cover crop) and run CV detection.
     */
    processFrame(source, displayW, displayH) {
      const srcW = source.videoWidth || source.naturalWidth || source.width;
      const srcH = source.videoHeight || source.naturalHeight || source.height;
      if (!srcW || !srcH || !displayW || !displayH) return null;

      const t0 = performance.now();
      const aspect = displayW / displayH;
      const w = this.workWidth;
      const h = Math.max(120, Math.round(w / aspect));
      if (this.workCanvas.width !== w || this.workCanvas.height !== h) {
        this.workCanvas.width = w;
        this.workCanvas.height = h;
      }

      const scale = Math.max(w / srcW, h / srcH);
      const dw = srcW * scale;
      const dh = srcH * scale;
      this.workCtx.drawImage(source, (w - dw) * 0.5, (h - dh) * 0.5, dw, dh);

      const imgData = this.workCtx.getImageData(0, 0, w, h);

      // When LOCKED, track strictly inside a tight local ROI around the locked ball first
      // so spare balls or bright spots elsewhere on the green can never steal lock!
      let localRoi = null;
      if (this.status === "locked" && this.ball) {
        const bx = this.ball.u * w;
        const by = this.ball.v * h;
        const pad = Math.max(26, Math.round(this.ball.rNorm * h * 3.5));
        localRoi = {
          x0: Math.max(0, Math.floor(bx - pad)),
          y0: Math.max(0, Math.floor(by - pad)),
          x1: Math.min(w, Math.ceil(bx + pad)),
          y1: Math.min(h, Math.ceil(by + pad)),
        };
      }

      const best = this._detectInRGBA(imgData.data, w, h, localRoi);

      if (this.showGreenOverlay && this.greenCtx) {
        this._renderGreenOverlay(w, h);
      }

      const now = performance.now();
      const elapsed = now - t0;
      this.lastDetectMs = elapsed;
      if (elapsed > 0) this.fps = Math.round(1000 / Math.max(16, elapsed));

      const minConf = this.tapRoi ? 0.45 : 0.60;
      if (best && best.confidence >= minConf) {
        const uNorm = best.u / w;
        const vNorm = best.v / h;
        const rNorm = best.r / h;

        if (this.status === "locked" && this.ball) {
          const jumpDist = Math.hypot(uNorm - this.ball.u, vNorm - this.ball.v);
          const maxJump = Math.max(0.045, this.ball.rNorm * 3.5);
          if (jumpDist <= maxJump) {
            const a = 0.30;
            this.ball = {
              u: this.ball.u + (uNorm - this.ball.u) * a,
              v: this.ball.v + (vNorm - this.ball.v) * a,
              rNorm: this.ball.rNorm + (rNorm - this.ball.rNorm) * a,
              confidence: best.confidence,
              greenSupport: best.greenSupport,
            };
            this.confidence = best.confidence;
            this.greenSupport = best.greenSupport;
            this.missedFrames = 0;
            this.emptyGreenFrames = 0;
            this.anchor = {
              u: this.ball.u,
              v: this.ball.v,
              rNorm: this.ball.rNorm,
              source: "cv",
            };
            this._recordHistory(this.anchor, now);
          } else {
            this._handleMiss(w, h, now);
          }
        } else {
          // Spatial hysteresis before promoting to LOCKED: must stay steady at same spot
          const prev = this._candidate;
          const sameSpot =
            prev &&
            Math.hypot(uNorm - prev.u, vNorm - prev.v) <= Math.max(0.032, rNorm * 2.5);
          if (sameSpot) {
            this.stableFrames += 1;
            const a = 0.4;
            this._candidate = {
              u: prev.u + (uNorm - prev.u) * a,
              v: prev.v + (vNorm - prev.v) * a,
              rNorm: prev.rNorm + (rNorm - prev.rNorm) * a,
              confidence: best.confidence,
              greenSupport: best.greenSupport,
            };
          } else {
            this.stableFrames = 1;
            this._candidate = {
              u: uNorm,
              v: vNorm,
              rNorm,
              confidence: best.confidence,
              greenSupport: best.greenSupport,
            };
          }

          this.missedFrames = 0;
          this.emptyGreenFrames = 0;
          this.confidence = best.confidence;
          this.greenSupport = best.greenSupport;

          const neededFrames = this.tapRoi ? 2 : 6;
          if (this.stableFrames >= neededFrames) {
            this.status = "locked";
            this.ball = { ...this._candidate };
            this.anchor = {
              u: this.ball.u,
              v: this.ball.v,
              rNorm: this.ball.rNorm,
              source: "cv",
            };
            this._recordHistory(this.anchor, now);
          } else if (this.status !== "manual" && this.status !== "launched") {
            this.status = "searching";
          }
        }
      } else {
        this._handleMiss(w, h, now);
      }

      return this.anchor || this.ball;
    }

    _measureCenterGreenFrac(uNorm, vNorm, rNorm, w, h) {
      if (!this._green) return 0;
      const cx = Math.round(uNorm * w);
      const cy = Math.round(vNorm * h);
      const rad = Math.max(3, Math.round(rNorm * h * 0.8));
      const r2 = rad * rad;
      let total = 0;
      let greenCnt = 0;
      for (let dy = -rad; dy <= rad; dy++) {
        const y = cy + dy;
        if (y < 0 || y >= h) continue;
        const row = y * w;
        for (let dx = -rad; dx <= rad; dx++) {
          if (dx * dx + dy * dy > r2) continue;
          const x = cx + dx;
          if (x < 0 || x >= w) continue;
          total++;
          if (this._green[row + x]) greenCnt++;
        }
      }
      return total > 0 ? greenCnt / total : 0;
    }

    _handleMiss(w = 0, h = 0, now = performance.now()) {
      this.missedFrames += 1;
      if (this.status === "locked" && this.ball) {
        const centerGreen =
          w > 0 && h > 0
            ? this._measureCenterGreenFrac(this.ball.u, this.ball.v, this.ball.rNorm, w, h)
            : 1;

        // Real ball departure reveals empty green turf right where the white ball used to sit;
        // a clubhead/hand/shadow passing over the ball is NOT green, so it won't falsely trigger!
        if (!this.requireGreen || centerGreen >= 0.40) {
          this.emptyGreenFrames += 1;
        } else {
          this.emptyGreenFrames = 0;
        }

        if (this.emptyGreenFrames >= 5) {
          if (this.anchor) {
            this.launchAnchor = {
              u: this.anchor.u,
              v: this.anchor.v,
              rNorm: this.anchor.rNorm,
              source: this.anchor.source || "cv",
              reason: "optical_launch",
              ts: now,
            };
          }
          this.status = "launched";
          this.ball = null;
          this.stableFrames = 0;
          this.emptyGreenFrames = 0;
          this._candidate = null;
          if (typeof this.onLaunch === "function") {
            this.onLaunch(this.launchAnchor || this.anchor);
          }
        } else if (this.missedFrames >= 18) {
          // Prolonged non-green occlusion (e.g. walked in front of camera): quietly release lock
          this.status = "searching";
          this.ball = null;
          this.stableFrames = 0;
          this.emptyGreenFrames = 0;
          this._candidate = null;
        }
      } else if (this.status === "launched" && this.missedFrames > 45) {
        this.status = "searching";
      } else if (this.status !== "manual" && this.status !== "launched" && this.status !== "locked") {
        this.status = "searching";
        if (this.missedFrames >= 3) {
          this.stableFrames = 0;
          this.emptyGreenFrames = 0;
          this._candidate = null;
          this.confidence = 0;
          this.greenSupport = 0;
        }
      }
    }

    _renderGreenOverlay(w, h) {
      if (this.greenCanvas.width !== w || this.greenCanvas.height !== h) {
        this.greenCanvas.width = w;
        this.greenCanvas.height = h;
      }
      const out = this.greenCtx.createImageData(w, h);
      const data = out.data;
      const green = this._green;
      const size = w * h;
      for (let i = 0; i < size; i++) {
        if (green[i]) {
          const i4 = i << 2;
          data[i4] = 56;
          data[i4 + 1] = 229;
          data[i4 + 2] = 140;
          data[i4 + 3] = 95;
        }
      }
      this.greenCtx.putImageData(out, 0, 0);
    }

    _detectInRGBA(rgba, w, h, overrideRoi = null) {
      const size = w * h;
      this._ensureBuffers(size);
      const luma = this._luma;
      const green = this._green;
      const mask = this._mask;
      const visited = this._visited;
      const queue = this._queue;
      const edgeX = this._edgeX;
      const edgeY = this._edgeY;
      const maxEdge = edgeX.length;

      let x0 = 0;
      let y0 = Math.floor(h * 0.16);
      let x1 = w;
      let y1 = h;
      if (overrideRoi) {
        x0 = overrideRoi.x0;
        y0 = overrideRoi.y0;
        x1 = overrideRoi.x1;
        y1 = overrideRoi.y1;
      } else if (this.tapRoi) {
        x0 = Math.max(0, Math.floor((this.tapRoi.u - this.tapRoi.halfW) * w));
        x1 = Math.min(w, Math.ceil((this.tapRoi.u + this.tapRoi.halfW) * w));
        y0 = Math.max(0, Math.floor((this.tapRoi.v - this.tapRoi.halfH) * h));
        y1 = Math.min(h, Math.ceil((this.tapRoi.v + this.tapRoi.halfH) * h));
      }

      green.fill(0);
      mask.fill(0);
      visited.fill(0);

      const minLuma = this.minLuma;
      const maxSat = this.maxSaturation;
      const isYellow = this.ballColor === "yellow";
      const strictness = this.greenStrictness;
      let greenCount = 0;

      for (let y = 0; y < h; y++) {
        const rowOff = y * w;
        const inY = y >= y0 && y < y1;
        for (let x = 0; x < w; x++) {
          const p = rowOff + x;
          const i4 = p << 2;
          const r = rgba[i4];
          const g = rgba[i4 + 1];
          const b = rgba[i4 + 2];
          const lum = (77 * r + 150 * g + 29 * b) >> 8;
          luma[p] = lum;

          if (isGreenTurfRGB(r, g, b, strictness)) {
            green[p] = 1;
            greenCount++;
          }

          if (inY && x >= x0 && x < x1 && lum >= minLuma) {
            if (isYellow) {
              if (r >= minLuma && g >= minLuma * 0.85 && r - b >= 45 && g - b >= 40) {
                mask[p] = 1;
              }
            } else {
              const cmax = r > g ? (r > b ? r : b) : g > b ? g : b;
              const cmin = r < g ? (r < b ? r : b) : g < b ? g : b;
              const sat = cmax > 0 ? (cmax - cmin) / cmax : 0;
              if (sat <= maxSat) {
                mask[p] = 1;
              }
            }
          }
        }
      }

      this.greenCoverage = size > 0 ? greenCount / size : 0;

      const minArea = Math.max(14, Math.floor(Math.PI * this.minRadiusPx * this.minRadiusPx * 0.7));
      const maxArea = Math.ceil(Math.PI * this.maxRadiusPx * this.maxRadiusPx * 1.35);

      const prevRef = this.ball || this._candidate;
      const prevU = prevRef ? prevRef.u * w : null;
      const prevV = prevRef ? prevRef.v * h : null;

      let best = null;

      for (let y = y0; y < y1; y++) {
        const rowOff = y * w;
        for (let x = x0; x < x1; x++) {
          const start = rowOff + x;
          if (!mask[start] || visited[start]) continue;

          let qHead = 0;
          let qTail = 0;
          queue[qTail++] = start;
          visited[start] = 1;

          let area = 0;
          let sumX = 0;
          let sumY = 0;
          let sumLum = 0;
          let bx0 = x;
          let bx1 = x;
          let by0 = y;
          let by1 = y;
          let edgeCount = 0;

          while (qHead < qTail) {
            const idx = queue[qHead++];
            const cy = (idx / w) | 0;
            const cx = idx - cy * w;
            area++;
            sumX += cx;
            sumY += cy;
            sumLum += luma[idx];
            if (cx < bx0) bx0 = cx;
            if (cx > bx1) bx1 = cx;
            if (cy < by0) by0 = cy;
            if (cy > by1) by1 = cy;

            let isEdge = false;
            if (cx > x0) {
              const n = idx - 1;
              if (mask[n]) {
                if (!visited[n]) {
                  visited[n] = 1;
                  queue[qTail++] = n;
                }
              } else {
                isEdge = true;
              }
            } else {
              isEdge = true;
            }
            if (cx + 1 < x1) {
              const n = idx + 1;
              if (mask[n]) {
                if (!visited[n]) {
                  visited[n] = 1;
                  queue[qTail++] = n;
                }
              } else {
                isEdge = true;
              }
            } else {
              isEdge = true;
            }
            if (cy > y0) {
              const n = idx - w;
              if (mask[n]) {
                if (!visited[n]) {
                  visited[n] = 1;
                  queue[qTail++] = n;
                }
              } else {
                isEdge = true;
              }
            } else {
              isEdge = true;
            }
            if (cy + 1 < y1) {
              const n = idx + w;
              if (mask[n]) {
                if (!visited[n]) {
                  visited[n] = 1;
                  queue[qTail++] = n;
                }
              } else {
                isEdge = true;
              }
            } else {
              isEdge = true;
            }

            if (isEdge && edgeCount < maxEdge) {
              edgeX[edgeCount] = cx;
              edgeY[edgeCount] = cy;
              edgeCount++;
            }
          }

          if (area < minArea || area > maxArea) continue;

          const bw = bx1 - bx0 + 1;
          const bh = by1 - by0 + 1;
          const aspect = bw < bh ? bw / bh : bh / bw;
          if (aspect < 0.68) continue;

          const fill = area / (Math.PI * (bw * 0.5) * (bh * 0.5));
          if (fill < 0.62 || fill > 1.20) continue;

          const u = sumX / area;
          const v = sumY / area;
          const r = Math.sqrt(area / Math.PI);
          const meanBallLum = sumLum / area;

          // Radial roundness check (rejects jagged reflections, text, shoe logos)
          let roundness = 0.5;
          if (edgeCount >= 8) {
            let sumD = 0;
            for (let i = 0; i < edgeCount; i++) {
              sumD += Math.hypot(edgeX[i] - u, edgeY[i] - v);
            }
            const meanD = sumD / edgeCount;
            if (meanD > 0.5) {
              let varD = 0;
              for (let i = 0; i < edgeCount; i++) {
                const diff = Math.hypot(edgeX[i] - u, edgeY[i] - v) - meanD;
                varD += diff * diff;
              }
              const radialCV = Math.sqrt(varD / edgeCount) / meanD;
              if (radialCV > 0.24) continue;
              roundness = Math.max(0, 1 - radialCV * 3.0);
            }
          }

          // 16-point dual-ring surround check for luma contrast + green turf presence
          let ringLumSum = 0;
          let ringCnt = 0;
          let ringGreen = 0;
          const ringRadii = [Math.max(r * 1.55, r + 3.0), Math.max(r * 2.15, r + 5.0)];
          for (let ri = 0; ri < 2; ri++) {
            const rr = ringRadii[ri];
            for (let k = 0; k < 16; k++) {
              const ang = RING_ANGLES[k];
              const sx = Math.round(u + Math.cos(ang) * rr);
              const sy = Math.round(v + Math.sin(ang) * rr);
              if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
                const sp = sy * w + sx;
                ringLumSum += luma[sp];
                ringGreen += green[sp];
                ringCnt++;
              }
            }
          }
          if (ringCnt < 10) continue;
          const contrast = (meanBallLum - ringLumSum / ringCnt) / 255;
          if (contrast < 0.14) continue;

          // Downward turf fan beneath ball (supports balls elevated on tees over a green mat)
          let belowGreen = 0;
          let belowCnt = 0;
          const belowRadii = [Math.max(r * 1.4, r + 3), Math.max(r * 2.2, r + 5), Math.max(r * 3.2, r + 8)];
          for (let bi = 0; bi < 3; bi++) {
            const br = belowRadii[bi];
            for (let k = 0; k < BELOW_ANGLES.length; k++) {
              const ang = BELOW_ANGLES[k];
              const sx = Math.round(u + Math.cos(ang) * br);
              const sy = Math.round(v + Math.sin(ang) * br);
              if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
                belowGreen += green[sy * w + sx];
                belowCnt++;
              }
            }
          }

          const ringGreenFrac = ringGreen / ringCnt;
          const belowGreenFrac = belowCnt >= 6 ? belowGreen / belowCnt : ringGreenFrac;
          const greenSupport = Math.max(ringGreenFrac, belowGreenFrac * 0.95);

          // Hard green-turf gate eliminates non-green background noise (lights, walls, shoes)
          if (this.requireGreen && greenSupport < this.minGreenFraction) {
            continue;
          }

          const circScore = Math.max(0, 1 - Math.abs(1 - fill) * 1.8);
          let score =
            0.22 * aspect +
            0.20 * circScore +
            0.18 * roundness +
            0.24 * Math.min(1, contrast * 2.2) +
            (this.requireGreen ? 0.30 : 0.18) * Math.min(1, greenSupport * 1.25);

          if (!this.tapRoi && v > h * 0.45) {
            score += 0.04;
          }

          if (prevU !== null && prevV !== null) {
            const dist = Math.hypot(u - prevU, v - prevV);
            const gate = Math.max(20, r * 3.0);
            if (dist < gate) {
              score += 0.12 * (1 - dist / gate);
            }
          }

          const confidence = Math.min(1, score);
          // Rank by unclamped rawScore so proximity/green bonuses still break ties above 1.0!
          if (!best || score > best.rawScore) {
            best = { u, v, r, confidence, rawScore: score, area, greenSupport };
          }
        }
      }

      return best;
    }
  }

  /**
   * Pixel-exact monocular AR pinhole projection anchored onto the detected golf ball.
   * Mirrors src/r10/ar.py ARCameraCalibration.
   */
  function createARProjection(width, height, anchor, opts) {
    const ballU = anchor.u * width;
    const ballV = anchor.v * height;
    const ballRadiusPx = Math.max(2, anchor.rNorm * height);

    const fovYDeg = Math.max(20, Math.min(110, opts.fovYDeg ?? 54));
    const yawDeg = opts.yawDeg ?? 0;
    const pitchDeg = opts.pitchDeg ?? 8;
    const rollDeg = opts.rollDeg ?? 0;
    const cameraHeightM = opts.cameraHeightM ?? 1.25;
    const depthMode = opts.depthMode || "height";
    const manualDepthM = opts.manualDepthM ?? 3.0;

    const f = (height * 0.5) / Math.tan((fovYDeg * Math.PI) / 360);
    const yaw = (yawDeg * Math.PI) / 180;
    const pitch = (pitchDeg * Math.PI) / 180;
    const roll = (rollDeg * Math.PI) / 180;

    const cyw = Math.cos(yaw);
    const syw = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);

    function worldToCamDir(x, y, z) {
      const x1 = x * cyw - z * syw;
      const y1 = y;
      const z1 = x * syw + z * cyw;

      const x2 = x1;
      const y2 = y1 * cp + z1 * sp;
      const z2 = -y1 * sp + z1 * cp;

      return [x2 * cr - y2 * sr, x2 * sr + y2 * cr, z2];
    }

    function camToWorldDir(cx, cy, cz) {
      const x2 = cx * cr + cy * sr;
      const y2 = -cx * sr + cy * cr;
      const z2 = cz;

      const x1 = x2;
      const y1 = y2 * cp - z2 * sp;
      const z1 = y2 * sp + z2 * cp;

      return [x1 * cyw + z1 * syw, y1, -x1 * syw + z1 * cyw];
    }

    const xn = (ballU - width * 0.5) / f;
    const yn = -(ballV - height * 0.5) / f;

    let depthM = manualDepthM;
    if (depthMode === "ball_size" && ballRadiusPx >= 1.5) {
      depthM = Math.max(0.8, Math.min(12.0, (f * BALL_RADIUS_M) / ballRadiusPx));
    } else if (depthMode === "height") {
      const [, wy] = camToWorldDir(xn, yn, 1);
      if (wy < -0.04) {
        depthM = Math.max(0.8, Math.min(12.0, cameraHeightM / -wy));
      }
    }

    const bx = xn * depthM;
    const by = yn * depthM;
    const bz = depthM;

    function project(pt) {
      const [rx, ry, rz] = worldToCamDir(pt[0], pt[1], pt[2]);
      const cx = rx + bx;
      const cy = ry + by;
      const cz = rz + bz;
      if (cz <= 0.15) return null;
      return {
        x: width * 0.5 + (cx / cz) * f,
        y: height * 0.5 - (cy / cz) * f,
        z: cz,
        scale: f / cz,
      };
    }

    return {
      project,
      ballU,
      ballV,
      ballRadiusPx,
      depthM,
      focalPx: f,
    };
  }

  /**
   * Draw AR horizon, ground target corridor, distance arcs, optional green mask, and CV reticle.
   */
  function drawARGuides(ctx, w, h, arProj, tracker, units, showGuides = true) {
    // Optional green-turf detection debug overlay so user can verify their mat/grass is seen
    if (tracker.showGreenOverlay && tracker.greenCanvas.width > 0) {
      ctx.save();
      ctx.drawImage(tracker.greenCanvas, 0, 0, w, h);
      ctx.restore();
    }

    if (showGuides) {
      const hLeft = arProj.project([-900, 0, 2000]);
      const hRight = arProj.project([900, 0, 2000]);
      if (hLeft && hRight) {
        ctx.save();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
        ctx.lineWidth = 1;
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.moveTo(hLeft.x, hLeft.y);
        ctx.lineTo(hRight.x, hRight.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(56, 189, 248, 0.7)";
        ctx.font = "600 9.5px -apple-system, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("AR HORIZON", Math.min(w - 12, hRight.x - 10), Math.max(16, hRight.y - 5));
        ctx.restore();
      }

      ctx.save();
      ctx.strokeStyle = "rgba(56, 229, 140, 0.42)";
      ctx.lineWidth = 1.4;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      let started = false;
      for (let z = 0; z <= 250; z += 10) {
        const p = arProj.project([0, 0, z]);
        if (!p) continue;
        if (!started) {
          ctx.moveTo(p.x, p.y);
          started = true;
        } else {
          ctx.lineTo(p.x, p.y);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);

      const stepM = units === "imperial" ? 50 / YARDS_PER_METER : 50;
      for (let ring = 1; ring <= 4; ring++) {
        const distM = ring * stepM;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        let s = false;
        for (let ang = -14; ang <= 14; ang += 3.5) {
          const rad = (ang * Math.PI) / 180;
          const p = arProj.project([Math.sin(rad) * distM, 0, Math.cos(rad) * distM]);
          if (!p) continue;
          if (!s) {
            ctx.moveTo(p.x, p.y);
            s = true;
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.stroke();

        const lblP = arProj.project([Math.sin(0.18) * distM, 0, Math.cos(0.18) * distM]);
        if (lblP && lblP.x > 10 && lblP.x < w - 30 && lblP.y > 10 && lblP.y < h - 10) {
          ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
          ctx.font = "600 10px -apple-system, sans-serif";
          ctx.textAlign = "left";
          ctx.fillText(`${ring * 50}${units === "imperial" ? "yd" : "m"}`, lblP.x + 4, lblP.y + 3);
        }
      }
      ctx.restore();
    }

    if (tracker.tapRoi && showGuides) {
      const rx = (tracker.tapRoi.u - tracker.tapRoi.halfW) * w;
      const ry = (tracker.tapRoi.v - tracker.tapRoi.halfH) * h;
      const rw = tracker.tapRoi.halfW * 2 * w;
      const rh = tracker.tapRoi.halfH * 2 * h;
      ctx.save();
      ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }

    const bx = arProj.ballU;
    const by = arProj.ballV;
    const br = Math.max(10, arProj.ballRadiusPx * 1.45);
    const isLocked = tracker.status === "locked";
    const ringColor = isLocked ? "#38e58c" : "#38bdf8";

    ctx.save();
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 2;
    ctx.shadowColor = ringColor;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.arc(bx, by, br, 0, Math.PI * 2);
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.lineWidth = 1.4;
    const t0 = br + 3;
    const t1 = br + 9;
    ctx.beginPath();
    ctx.moveTo(bx - t1, by);
    ctx.lineTo(bx - t0, by);
    ctx.moveTo(bx + t0, by);
    ctx.lineTo(bx + t1, by);
    ctx.moveTo(bx, by - t1);
    ctx.lineTo(bx, by - t0);
    ctx.moveTo(bx, by + t0);
    ctx.lineTo(bx, by + t1);
    ctx.stroke();

    const confPct = Math.round((tracker.confidence || 0) * 100);
    const greenPct = Math.round((tracker.greenSupport || 0) * 100);
    const label = isLocked
      ? `BALL LOCK ${confPct}% (GREEN ${greenPct}%) · ${arProj.depthM.toFixed(1)}m`
      : `ANCHOR · ${arProj.depthM.toFixed(1)}m`;

    ctx.font = "700 10px -apple-system, sans-serif";
    const tw = ctx.measureText(label).width;
    const px = Math.min(w - tw - 16, Math.max(8, bx + br + 10));
    const py = Math.max(20, Math.min(h - 10, by + 3));
    ctx.fillStyle = "rgba(8, 13, 22, 0.82)";
    ctx.fillRect(px - 5, py - 11, tw + 10, 16);
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(px - 5, py - 11, tw + 10, 16);
    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "left";
    ctx.fillText(label, px, py);
    ctx.restore();
  }

  /**
   * Draw a pinned pre-shot origin marker at the exact spot a shot was struck from.
   */
  function drawShotOriginMarker(ctx, w, h, shotProj, color, isPrimary) {
    const x = shotProj.ballU;
    const y = shotProj.ballV;
    const r = isPrimary ? Math.max(7, shotProj.ballRadiusPx * 1.15) : 5;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = isPrimary ? 2.2 : 1.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, isPrimary ? 3.2 : 2.2, 0, Math.PI * 2);
    ctx.fill();

    if (isPrimary) {
      const label = "SHOT ORIGIN";
      ctx.font = "700 9.5px -apple-system, sans-serif";
      const tw = ctx.measureText(label).width;
      const lx = Math.max(8, Math.min(w - tw - 14, x - tw * 0.5));
      const ly = Math.min(h - 8, y + r + 15);
      ctx.fillStyle = "rgba(8, 13, 22, 0.82)";
      ctx.fillRect(lx - 4, ly - 10, tw + 8, 14);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.strokeRect(lx - 4, ly - 10, tw + 8, 14);
      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "left";
      ctx.fillText(label, lx, ly);
    }
    ctx.restore();
  }

  /**
   * Project and draw the virtual Wedge Ladder target green, tolerance zone,
   * gold bullseye ring, flagstick + pennant, and broadcast tag onto the AR ground plane.
   */
  function drawARTargetPin(ctx, w, h, arProj, target, units) {
    if (!arProj || !target || !target.targetM || target.targetM <= 0) return;
    const zCenter = target.targetM;
    const tolM = Math.max(0.4, target.tolM || 2.74);
    const bullM = Math.max(0.3, target.bullseyeM || 0.9144);
    const checkOffline = !!target.checkOffline;

    const projectLoop = (radiusM, segments = 36) => {
      const pts = [];
      for (let i = 0; i < segments; i++) {
        const ang = (Math.PI * 2 * i) / segments;
        const p = arProj.project([Math.cos(ang) * radiusM, 0, zCenter + Math.sin(ang) * radiusM]);
        if (p) pts.push(p);
      }
      return pts;
    };

    const drawPoly = (pts, fillStyle, strokeStyle, lineWidth = 1.5, dash = []) => {
      if (pts.length < 3) return;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fill();
      }
      if (strokeStyle) {
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = lineWidth;
        if (dash.length) ctx.setLineDash(dash);
        ctx.stroke();
      }
      ctx.restore();
    };

    // 1. Target green patch
    const greenR = Math.max(tolM * 1.5, 4.5);
    const greenLoop = projectLoop(greenR, 36);
    drawPoly(greenLoop, "rgba(22, 163, 74, 0.24)", "rgba(134, 239, 172, 0.42)", 1.2);

    // 2. Tolerance Zone: distance band OR 2D pin radius circle
    if (checkOffline) {
      const tolLoop = projectLoop(tolM, 36);
      drawPoly(tolLoop, "rgba(56, 229, 140, 0.24)", "#38e58c", 2.0);
    } else {
      const zNear = Math.max(1, zCenter - tolM);
      const zFar = zCenter + tolM;
      const halfW = Math.min(18, Math.max(8, zCenter * 0.28));
      const bandPts = [];
      const steps = 12;
      for (let i = 0; i <= steps; i++) {
        const x = -halfW + (2 * halfW * i) / steps;
        const p = arProj.project([x, 0, zNear]);
        if (p) bandPts.push(p);
      }
      for (let i = steps; i >= 0; i--) {
        const x = -halfW + (2 * halfW * i) / steps;
        const p = arProj.project([x, 0, zFar]);
        if (p) bandPts.push(p);
      }
      drawPoly(bandPts, "rgba(56, 229, 140, 0.20)", "rgba(56, 229, 140, 0.72)", 1.5, [6, 5]);

      const tolLoop = projectLoop(tolM, 32);
      drawPoly(tolLoop, "rgba(56, 229, 140, 0.14)", "rgba(56, 229, 140, 0.8)", 1.6);
    }

    // 3. Inner gold bullseye ring (1 yd radius)
    const bullLoop = projectLoop(bullM, 28);
    drawPoly(bullLoop, "rgba(250, 204, 21, 0.32)", "#facc15", 1.8);

    // 4. Pin Flagstick, Pennant & Broadcast Tag
    const base = arProj.project([0, 0, zCenter]);
    const top = arProj.project([0, 2.55, zCenter]);
    if (!base || !top) return;

    ctx.save();
    // Cup dot
    ctx.fillStyle = "rgba(8, 13, 22, 0.85)";
    ctx.beginPath();
    ctx.ellipse(base.x, base.y, 4.2, 1.9, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#facc15";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Flagstick pole
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 2.4;
    ctx.shadowColor = "rgba(0,0,0,0.65)";
    ctx.shadowBlur = 4;
    ctx.beginPath();
    ctx.moveTo(base.x, base.y);
    ctx.lineTo(top.x, top.y);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Pennant (amber + emerald accent)
    const polePx = Math.max(18, Math.hypot(top.x - base.x, top.y - base.y));
    const flagW = Math.max(15, Math.min(30, polePx * 0.42));
    const flagH = Math.max(9, Math.min(16, polePx * 0.22));
    const wave = Math.sin(performance.now() * 0.005) * 2.2;

    const grad = ctx.createLinearGradient(top.x, top.y, top.x + flagW, top.y + flagH * 0.5);
    grad.addColorStop(0, "#f59e0b");
    grad.addColorStop(1, "#38e58c");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(top.x, top.y + 1);
    ctx.quadraticCurveTo(top.x + flagW * 0.55, top.y + flagH * 0.2 + wave, top.x + flagW, top.y + flagH * 0.5 + wave * 0.6);
    ctx.lineTo(top.x, top.y + flagH + 1);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = 0.8;
    ctx.stroke();

    // Floating broadcast tag
    const distText =
      units === "metric"
        ? `${zCenter.toFixed(1)} m`
        : `${Math.round(target.targetYd ?? zCenter * YARDS_PER_METER)} yd`;
    const label = `TARGET ${distText}`;
    ctx.font = "800 10.5px -apple-system, sans-serif";
    const padX = 8;
    const tw = ctx.measureText(label).width;
    const bw = tw + padX * 2;
    const bh = 21;
    const cx = Math.max(bw * 0.5 + 8, Math.min(w - bw * 0.5 - 8, top.x));
    const cy = Math.max(bh * 0.5 + 8, Math.min(h - bh * 0.5 - 8, top.y - 16));
    const bx = cx - bw * 0.5;
    const by = cy - bh * 0.5;

    ctx.fillStyle = "rgba(8, 13, 22, 0.88)";
    ctx.strokeStyle = "#fbbf24";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    const r = 6;
    ctx.moveTo(bx + r, by);
    ctx.lineTo(bx + bw - r, by);
    ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
    ctx.lineTo(bx + bw, by + bh - r);
    ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - r, by + bh);
    ctx.lineTo(bx + r, by + bh);
    ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - r);
    ctx.lineTo(bx, by + r);
    ctx.quadraticCurveTo(bx, by, bx + r, by);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#fef3c7";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, cx, cy + 0.5);
    ctx.restore();
  }

  window.R10CV = {
    isGreenTurfRGB,
    GolfBallTracker,
    createARProjection,
    drawARGuides,
    drawShotOriginMarker,
    drawARTargetPin,
  };
})();
