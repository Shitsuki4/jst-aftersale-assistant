// 摄像头实时预览 + Canvas 叠字水印 + MediaRecorder 分片直存本地 + 音效反馈
(function () {
  const state = {
    settings: {
      auto_record: true,
      auto_stop_on_save: true,
      show_preview: true,
      camera_id: "",
      resolution: "1280x720",
      fps: 24,
      rotation: 0,
      mirror: false,
      overlay_time: true,
      overlay_tracking: true,
      overlay_owner: true,
      overlay_order: true,
      overlay_sku: true,
      sound_enabled: true,
      sound_volume: 70,
      disk_warn_gb: 10,
    },
    stream: null,
    videoEl: null,
    canvas: null,
    ctx: null,
    drawTimer: null,
    recorder: null,
    activeVideoId: null,
    activeTracking: "",
    recStartAt: 0,
    timerInterval: null,
    uploadChain: Promise.resolve(),
    overlay: {
      tracking: "",
      owner: "",
      orderInfo: "",
      skuInfo: "",
    },
  };

  // ---------------- Web Audio 提示音 ----------------
  let audioCtx = null;
  function beep(type) {
    if (!state.settings.sound_enabled) return;
    const vol = Math.max(0, Math.min(1, (Number(state.settings.sound_volume) || 70) / 100)) * 0.25;
    if (vol <= 0) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume();
      const seq = {
        ok: [[880, 0.08]],
        rec: [[660, 0.07], [990, 0.09]],
        saved: [[784, 0.07], [1046, 0.12]],
        warn: [[520, 0.11], [440, 0.11]],
        err: [[300, 0.16], [240, 0.18]],
      }[type] || [[800, 0.08]];
      let t = audioCtx.currentTime;
      for (const [freq, dur] of seq) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = type === "err" ? "sawtooth" : "sine";
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(vol, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(t);
        osc.stop(t + dur + 0.01);
        t += dur + 0.03;
      }
    } catch {}
  }

  function formatNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatElapsed(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function parseRes(resStr) {
    const m = String(resStr || "1280x720").match(/^(\d+)x(\d+)$/);
    return m ? [Number(m[1]), Number(m[2])] : [1280, 720];
  }

  function updateStatusUI() {
    const sideDot = document.getElementById("side-rec-dot");
    const sideTitle = document.getElementById("side-rec-title");
    const sideSub = document.getElementById("side-rec-sub");
    const dockDot = document.getElementById("dock-rec-dot");
    const dockTitle = document.getElementById("dock-title");
    const btnRec = document.getElementById("btn-cam-rec");
    const btnStop = document.getElementById("btn-cam-stop");
    const btnSideStop = document.getElementById("btn-side-stop-rec");
    const btnTopStop = document.getElementById("btn-top-stop-rec");
    const placeholder = document.getElementById("cam-placeholder");

    const isReady = Boolean(state.stream);
    const isRec = Boolean(state.recorder && state.recorder.state === "recording");

    if (placeholder) placeholder.hidden = isReady;
    if (btnRec) btnRec.hidden = isRec;
    if (btnStop) btnStop.hidden = !isRec;
    if (btnSideStop) btnSideStop.hidden = !isRec;
    if (btnTopStop) btnTopStop.hidden = !isRec;

    const cls = isRec ? "rec-dot rec" : isReady ? "rec-dot ready" : "rec-dot";
    if (sideDot) sideDot.className = cls;
    if (dockDot) dockDot.className = cls;

    if (isRec) {
      if (sideTitle) sideTitle.textContent = "视频举证 · 正在录制";
      if (sideSub) sideSub.textContent = `当前单号：${state.activeTracking || "手动录像"}`;
      if (dockTitle) dockTitle.textContent = `REC · ${state.activeTracking || "手动录像"}`;
    } else if (isReady) {
      if (sideTitle) sideTitle.textContent = "视频举证 · 摄像头就绪";
      if (sideSub) sideSub.textContent = state.settings.auto_record ? "扫码即自动开录并叠加水印" : "自动录像已关闭，可手动开录";
      if (dockTitle) dockTitle.textContent = "摄像头监控 · 就绪";
    } else {
      if (sideTitle) sideTitle.textContent = "视频举证 · 未启动";
      if (sideSub) sideSub.textContent = "点击「监控浮窗」开启摄像头预览";
      if (dockTitle) dockTitle.textContent = "摄像头监控 · 未启动";
    }
  }

  // ---------------- Canvas 渲染 + 实时水印 ----------------
  function drawFrame() {
    if (!state.canvas || !state.ctx || !state.videoEl) return;
    const v = state.videoEl;
    if (v.readyState < 2) return;
    const ctx = state.ctx;
    const cw = state.canvas.width;
    const ch = state.canvas.height;
    const rot = Number(state.settings.rotation) || 0;
    const mirror = Boolean(state.settings.mirror);

    ctx.save();
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, cw, ch);
    ctx.translate(cw / 2, ch / 2);
    if (rot) ctx.rotate((rot * Math.PI) / 180);
    if (mirror) ctx.scale(-1, 1);

    const vw = v.videoWidth || cw;
    const vh = v.videoHeight || ch;
    const swapped = rot === 90 || rot === 270;
    const drawW = swapped ? ch : cw;
    const drawH = swapped ? cw : ch;
    const scale = Math.min(drawW / vw, drawH / vh);
    const rw = vw * scale;
    const rh = vh * scale;
    ctx.drawImage(v, -rw / 2, -rh / 2, rw, rh);
    ctx.restore();

    // 顶部水印条
    const topParts = [];
    if (state.recorder && state.recorder.state === "recording") {
      topParts.push("● REC");
    }
    if (state.settings.overlay_time) {
      topParts.push(formatNow());
    }
    if (state.settings.overlay_tracking && state.overlay.tracking) {
      topParts.push(`单号: ${state.overlay.tracking}`);
    }
    if (state.settings.overlay_owner && state.overlay.owner) {
      topParts.push(`商家: ${state.overlay.owner}`);
    }

    const fontSize = Math.max(16, Math.round(ch * 0.032));
    ctx.font = `700 ${fontSize}px Consolas, "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = "middle";

    if (topParts.length) {
      const barH = Math.round(fontSize * 1.9);
      ctx.fillStyle = "rgba(12, 16, 32, 0.62)";
      ctx.fillRect(0, 0, cw, barH);
      let x = 14;
      for (const p of topParts) {
        ctx.fillStyle = p === "● REC" ? "#f87171" : "#ffffff";
        ctx.fillText(p, x, barH / 2);
        x += ctx.measureText(p).width + 22;
      }
    }

    // 底部水印条（原单信息 + 最新商品）
    const botParts = [];
    if (state.settings.overlay_order && state.overlay.orderInfo) {
      botParts.push(state.overlay.orderInfo);
    }
    if (state.settings.overlay_sku && state.overlay.skuInfo) {
      botParts.push(state.overlay.skuInfo);
    }
    if (botParts.length) {
      const barH = Math.round(fontSize * 1.85);
      ctx.fillStyle = "rgba(12, 16, 32, 0.62)";
      ctx.fillRect(0, ch - barH, cw, barH);
      ctx.fillStyle = "#fde68a";
      ctx.fillText(botParts.join("  |  "), 14, ch - barH / 2);
    }
  }

  async function enumerateCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "videoinput");
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("当前浏览器不支持摄像头访问（请使用 Edge / Chrome 打开 localhost）");
    }
    stopCameraOnly();
    const [w, h] = parseRes(state.settings.resolution);
    const fps = Number(state.settings.fps) || 24;
    const videoConstraint = {
      width: { ideal: w },
      height: { ideal: h },
      frameRate: { ideal: fps },
    };
    if (state.settings.camera_id) {
      videoConstraint.deviceId = { exact: state.settings.camera_id };
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
    } catch {
      // 设备 ID 失效时自动回退默认摄像头
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: w }, height: { ideal: h } },
        audio: false,
      });
    }

    state.stream = stream;
    if (!state.videoEl) {
      state.videoEl = document.createElement("video");
      state.videoEl.muted = true;
      state.videoEl.playsInline = true;
    }
    state.videoEl.srcObject = stream;
    await state.videoEl.play();

    state.canvas = document.getElementById("cam-canvas");
    state.ctx = state.canvas.getContext("2d");
    state.canvas.width = w;
    state.canvas.height = h;

    const intervalMs = Math.max(25, Math.round(1000 / fps));
    state.drawTimer = setInterval(drawFrame, intervalMs);
    drawFrame();
    updateStatusUI();
    return true;
  }

  function stopCameraOnly() {
    if (state.drawTimer) {
      clearInterval(state.drawTimer);
      state.drawTimer = null;
    }
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }
    updateStatusUI();
  }

  function pickMimeType() {
    const candidates = [
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8",
      "video/webm",
      "video/mp4",
    ];
    for (const c of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
    }
    return "video/webm";
  }

  async function startRecording(meta = {}) {
    if (!state.stream) {
      await startCamera();
    }
    if (state.recorder && state.recorder.state === "recording") {
      await stopRecording({ reason: "switch" });
    }
    const tracking = String(meta.tracking_no || state.overlay.tracking || "").trim();
    const mimeType = pickMimeType();

    const resp = await fetch("/api/video/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tracking_no: tracking,
        owner_co_id: meta.owner_co_id || 0,
        owner_name: meta.owner_name || state.overlay.owner || "",
        order_soid: meta.order_soid || "",
        mime_type: mimeType,
      }),
    }).then((r) => r.json());

    if (!resp.ok) throw new Error(resp.msg || "无法创建录像文件");
    const vid = resp.id;
    state.activeVideoId = vid;
    state.activeTracking = tracking;
    state.recStartAt = Date.now();
    state.uploadChain = Promise.resolve();

    const fps = Number(state.settings.fps) || 24;
    const canvasStream = state.canvas.captureStream(fps);
    const rec = new MediaRecorder(canvasStream, {
      mimeType,
      videoBitsPerSecond: 1800000,
    });
    state.recorder = rec;

    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        const blob = ev.data;
        state.uploadChain = state.uploadChain.then(async () => {
          try {
            await fetch(`/api/video/chunk?id=${vid}`, {
              method: "POST",
              headers: { "Content-Type": "application/octet-stream" },
              body: blob,
            });
          } catch {}
        });
      }
    };

    rec.start(2500);
    beep("rec");
    const timerEl = document.getElementById("dock-timer");
    const topTimerEl = document.getElementById("top-rec-timer");
    if (state.timerInterval) clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      const txt = formatElapsed((Date.now() - state.recStartAt) / 1000);
      if (timerEl) timerEl.textContent = txt;
      if (topTimerEl) topTimerEl.textContent = txt;
    }, 500);
    updateStatusUI();
    return vid;
  }

  async function stopRecording(extra = {}) {
    const rec = state.recorder;
    const vid = state.activeVideoId;
    if (!rec || !vid) return null;

    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
    const timerEl = document.getElementById("dock-timer");
    if (timerEl) timerEl.textContent = "";

    const durationSec = (Date.now() - state.recStartAt) / 1000;
    state.recorder = null;
    state.activeVideoId = null;
    state.activeTracking = "";

    await new Promise((resolve) => {
      if (rec.state === "inactive") return resolve();
      rec.addEventListener("stop", resolve, { once: true });
      try {
        rec.stop();
      } catch {
        resolve();
      }
    });

    await state.uploadChain;
    await fetch("/api/video/finish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: vid,
        duration_sec: durationSec,
        sku_summary: extra.sku_summary || state.overlay.skuInfo || "",
        receipt_id: extra.receipt_id || null,
      }),
    }).catch(() => {});

    updateStatusUI();
    if (extra.reason !== "switch") beep("saved");
    return vid;
  }

  async function cancelRecording() {
    const rec = state.recorder;
    const vid = state.activeVideoId;
    if (!rec || !vid) return false;

    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
    const timerEl = document.getElementById("dock-timer");
    if (timerEl) timerEl.textContent = "";

    state.recorder = null;
    state.activeVideoId = null;
    state.activeTracking = "";

    await new Promise((resolve) => {
      if (rec.state === "inactive") return resolve();
      rec.addEventListener("stop", resolve, { once: true });
      try {
        rec.stop();
      } catch {
        resolve();
      }
    });

    await state.uploadChain;
    await fetch(`/api/videos?id=${vid}`, { method: "DELETE" }).catch(() => {});
    updateStatusUI();
    return true;
  }

  async function capturePhoto() {
    if (!state.stream || !state.canvas) {
      throw new Error("请先开启摄像头后再拍照存证");
    }
    drawFrame();
    const dataUrl = state.canvas.toDataURL("image/png");
    const resp = await fetch("/api/photo/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image_data: dataUrl,
        tracking_no: state.overlay.tracking || "",
        owner_name: state.overlay.owner || "",
        video_id: state.activeVideoId,
      }),
    }).then((r) => r.json());
    if (!resp.ok) throw new Error(resp.msg || "拍照保存失败");
    beep("ok");
    return resp;
  }

  function setOverlay(patch) {
    Object.assign(state.overlay, patch || {});
  }

  function applySettings(cfg) {
    Object.assign(state.settings, cfg || {});
    updateStatusUI();
  }

  function showDock(visible) {
    const dock = document.getElementById("cam-dock");
    if (!dock) return;
    dock.hidden = !visible;
  }

  // ---------------- 可拖动悬浮监控窗 ----------------
  function initDockDrag() {
    const dock = document.getElementById("cam-dock");
    const hd = document.getElementById("cam-dock-hd");
    if (!dock || !hd) return;
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    hd.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      dragging = true;
      const r = dock.getBoundingClientRect();
      sx = e.clientX;
      sy = e.clientY;
      ox = r.left;
      oy = r.top;
      dock.style.right = "auto";
      dock.style.bottom = "auto";
      dock.style.left = ox + "px";
      dock.style.top = oy + "px";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const nx = Math.max(0, Math.min(window.innerWidth - 120, ox + e.clientX - sx));
      const ny = Math.max(0, Math.min(window.innerHeight - 60, oy + e.clientY - sy));
      dock.style.left = nx + "px";
      dock.style.top = ny + "px";
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
    });

    document.getElementById("btn-dock-min")?.addEventListener("click", () => {
      dock.classList.toggle("minimized");
    });
    document.getElementById("btn-dock-close")?.addEventListener("click", () => {
      dock.hidden = true;
    });
  }

  window.CamHub = {
    state,
    beep,
    enumerateCameras,
    startCamera,
    stopCameraOnly,
    startRecording,
    stopRecording,
    cancelRecording,
    capturePhoto,
    setOverlay,
    applySettings,
    showDock,
    initDockDrag,
    isRecording: () => Boolean(state.recorder && state.recorder.state === "recording"),
    isReady: () => Boolean(state.stream),
    activeVideoId: () => state.activeVideoId,
  };
})();
