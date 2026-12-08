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
    recording: null,
    timerInterval: null,
    overlay: {
      tracking: "",
      owner: "",
      orderInfo: "",
      skuInfo: "",
    },
  };

  let operations = Promise.resolve();
  function queueOperation(action) {
    const result = operations.then(action);
    operations = result.catch(() => {});
    return result;
  }

  async function mediaRequest(url, options, message) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
    } catch {
      throw new Error(message);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.ok !== true) throw new Error(data?.msg || message);
    return data;
  }

  function postMedia(url, body, message) {
    return mediaRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, message);
  }

  function isReady() {
    return Boolean(state.stream?.active);
  }

  function isRecording() {
    return state.recording?.recorder.state === "recording";
  }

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

    const ready = isReady();
    const isRec = isRecording();

    if (placeholder) placeholder.hidden = ready;
    if (btnRec) btnRec.hidden = isRec;
    if (btnStop) btnStop.hidden = !isRec;
    if (btnSideStop) btnSideStop.hidden = !isRec;
    if (btnTopStop) btnTopStop.hidden = !isRec;

    const cls = isRec ? "rec-dot rec" : ready ? "rec-dot ready" : "rec-dot";
    if (sideDot) sideDot.className = cls;
    if (dockDot) dockDot.className = cls;

    if (isRec) {
      if (sideTitle) sideTitle.textContent = "视频举证 · 正在录制";
      if (sideSub) sideSub.textContent = `当前单号：${state.recording.tracking || "手动录像"}`;
      if (dockTitle) dockTitle.textContent = `REC · ${state.recording.tracking || "手动录像"}`;
    } else if (ready) {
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

    const overlay = state.recording?.overlay || state.overlay;
    // 顶部水印条
    const topParts = [];
    if (isRecording()) {
      topParts.push("● REC");
    }
    if (state.settings.overlay_time) {
      topParts.push(formatNow());
    }
    if (state.settings.overlay_tracking && overlay.tracking) {
      topParts.push(`单号: ${overlay.tracking}`);
    }
    if (state.settings.overlay_owner && overlay.owner) {
      topParts.push(`商家: ${overlay.owner}`);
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
    if (state.settings.overlay_order && overlay.orderInfo) {
      botParts.push(overlay.orderInfo);
    }
    if (state.settings.overlay_sku && overlay.skuInfo) {
      botParts.push(overlay.skuInfo);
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

  async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("当前浏览器不支持摄像头访问（请使用 Edge / Chrome 打开 localhost）");
    }
    closeCamera();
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
    try {
      await state.videoEl.play();
    } catch (error) {
      closeCamera();
      throw error;
    }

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

  function closeCamera() {
    if (state.drawTimer) {
      clearInterval(state.drawTimer);
      state.drawTimer = null;
    }
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }
    if (state.videoEl) state.videoEl.srcObject = null;
    updateStatusUI();
  }

  function startCamera() {
    return queueOperation(async () => {
      await finishRecording({ reason: "switch" });
      return openCamera();
    });
  }

  function stopCameraOnly() {
    return queueOperation(async () => {
      try {
        await finishRecording();
      } finally {
        closeCamera();
      }
    });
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

  function matchesRecording(session, meta) {
    return session.tracking === String(meta.tracking_no || "").trim()
      && session.ownerId === Number(meta.owner_co_id || 0);
  }

  function startRecording(meta = {}) {
    const requested = {
      tracking_no: String(meta.tracking_no ?? state.overlay.tracking).trim(),
      owner_co_id: Number(meta.owner_co_id || 0),
      owner_name: String(meta.owner_name ?? state.overlay.owner).trim(),
      order_soid: String(meta.order_soid || ""),
    };
    const overlay = { ...state.overlay, tracking: requested.tracking_no, owner: requested.owner_name };
    return queueOperation(async () => {
      if (state.recording && !state.recording.error && isRecording() && matchesRecording(state.recording, requested)) {
        return state.recording.id;
      }
      await finishRecording({ reason: "switch" });
      if (!isReady()) await openCamera();
      if (!window.MediaRecorder || !state.canvas.captureStream) throw new Error("当前浏览器不支持录像");

      const mimeType = pickMimeType();
      const canvasStream = state.canvas.captureStream(Number(state.settings.fps) || 24);
      let recorder, resp;
      try {
        recorder = new MediaRecorder(canvasStream, { mimeType, videoBitsPerSecond: 1800000 });
        resp = await postMedia("/api/video/start", {
          ...requested, mime_type: recorder.mimeType || mimeType,
        }, "无法创建录像文件");
        if (!Number.isSafeInteger(resp.id) || resp.id <= 0) throw new Error("服务端未返回有效的录像编号");
      } catch (error) {
        canvasStream.getTracks().forEach((track) => track.stop());
        throw error;
      }

      const session = {
        id: resp.id,
        recorder,
        canvasStream,
        tracking: requested.tracking_no,
        ownerId: requested.owner_co_id,
        overlay,
        startedAt: Date.now(),
        bytes: 0,
        uploads: Promise.resolve(),
        error: null,
        uploadFailed: false,
        started: false,
        stopping: false,
        stopAt: null,
      };
      const cameraTracks = state.stream.getTracks();
      const onTrackEnded = () => interruptRecording(session, "摄像头已断开");
      session.removeTrackListeners = () => {
        for (const track of cameraTracks) track.removeEventListener("ended", onTrackEnded);
      };
      for (const track of cameraTracks) track.addEventListener("ended", onTrackEnded);
      session.stopped = new Promise((resolve) => {
        recorder.addEventListener("stop", () => {
          session.stopAt = Date.now();
          resolve();
          if (!session.stopping) interruptRecording(session, "录像意外停止");
        }, { once: true });
      });
      recorder.addEventListener("error", (event) => {
        interruptRecording(session, event.error?.message || "录像设备发生错误");
      });
      recorder.addEventListener("dataavailable", ({ data }) => {
        if (!data?.size) return;
        session.uploads = session.uploads.then(async () => {
          if (session.uploadFailed) return;
          try {
            const response = await mediaRequest(`/api/video/chunk?id=${session.id}&offset=${session.bytes}`, {
              method: "POST",
              headers: { "Content-Type": "application/octet-stream" },
              body: data,
            }, "录像分片上传失败");
            if (response.id !== session.id || response.size_bytes !== session.bytes + data.size) {
              throw new Error("服务端未确认完整的录像分片");
            }
            session.bytes = response.size_bytes;
          } catch (error) {
            session.uploadFailed = true;
            interruptRecording(session, error.message);
          }
        });
      });

      state.recording = session;
      drawFrame();
      try {
        recorder.start(2500);
        session.started = true;
      } catch (error) {
        session.error = `录像启动失败：${error.message}`;
        await finishRecording();
      }
      beep("rec");
      const timerEl = document.getElementById("dock-timer");
      const topTimerEl = document.getElementById("top-rec-timer");
      state.timerInterval = setInterval(() => {
        const elapsed = formatElapsed((Date.now() - session.startedAt) / 1000);
        if (timerEl) timerEl.textContent = elapsed;
        if (topTimerEl) topTimerEl.textContent = elapsed;
      }, 500);
      updateStatusUI();
      return session.id;
    });
  }

  function interruptRecording(session, message) {
    if (session.error) return;
    session.error = message;
    if (session.stopping) return;
    queueOperation(() => finishRecording({ video_id: session.id })).catch((error) => {
      window.dispatchEvent(new CustomEvent("camera-recording-error", {
        detail: { msg: error.message, videoId: session.id },
      }));
    });
  }

  async function drainRecording(session) {
    session.stopping = true;
    session.removeTrackListeners();
    try {
      if (session.recorder.state !== "inactive") session.recorder.stop();
      if (session.started) await session.stopped;
    } catch (error) {
      session.error ||= `录像停止失败：${error.message}`;
    } finally {
      session.canvasStream.getTracks().forEach((track) => track.stop());
    }
    await session.uploads;
  }

  function clearRecording() {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
    for (const id of ["dock-timer", "top-rec-timer"]) {
      const element = document.getElementById(id);
      if (element) element.textContent = "";
    }
    state.recording = null;
    drawFrame();
    updateStatusUI();
  }

  async function finishRecording(extra = {}) {
    const session = state.recording;
    if (!session || (extra.video_id != null && extra.video_id !== session.id)) return null;
    try {
      await drainRecording(session);
      const body = {
        id: session.id,
        duration_sec: ((session.stopAt || Date.now()) - session.startedAt) / 1000,
        sku_summary: extra.sku_summary ?? session.overlay.skuInfo,
        expected_size_bytes: session.bytes,
        interrupted: Boolean(session.error || !session.bytes),
      };
      let result;
      try {
        result = await postMedia("/api/video/finish", body, "录像保存失败");
      } catch {
        result = await postMedia("/api/video/finish", body, "录像保存失败");
      }
      if (result.id !== session.id) throw new Error("服务端未确认录像状态");
      if (result.status === "interrupted") {
        throw new Error(`${session.error || "录像数据不完整"}。已保留收到的录像数据，可在举证列表查看。`);
      }
      if (body.interrupted || result.status !== "saved" || result.recorded_size_bytes !== session.bytes) {
        throw new Error("服务端未确认完整录像，请在举证列表检查。");
      }
      if (extra.receipt_id && result.receipt_id !== extra.receipt_id) {
        throw new Error("录像已保存，未能关联本次收货记录。");
      }
      if (extra.reason !== "switch") beep("saved");
      return session.id;
    } catch (error) {
      beep("err");
      throw error;
    } finally {
      clearRecording();
    }
  }

  function stopRecording(extra = {}) {
    return queueOperation(() => finishRecording(extra));
  }

  function cancelRecording(extra = {}) {
    return queueOperation(async () => {
      const session = state.recording;
      if (!session || (extra.video_id != null && extra.video_id !== session.id)) return false;
      await drainRecording(session);
      try {
        const response = await mediaRequest(`/api/videos?id=${session.id}`, { method: "DELETE" }, "录像删除失败");
        if (response.id !== session.id) throw new Error("服务端未确认录像删除");
        return true;
      } catch (error) {
        session.error ||= error.message;
        await finishRecording();
        throw error;
      } finally {
        clearRecording();
      }
    });
  }

  function capturePhoto() {
    return queueOperation(async () => {
      if (!isReady() || !state.canvas || state.videoEl.readyState < 2) {
        throw new Error("请先开启摄像头后再拍照存证");
      }
      const session = state.recording;
      const overlay = session?.overlay || state.overlay;
      drawFrame();
      const response = await postMedia("/api/photo/save", {
        image_data: state.canvas.toDataURL("image/png"),
        tracking_no: overlay.tracking,
        owner_name: overlay.owner,
        video_id: session?.id,
        owner_co_id: session?.ownerId,
      }, "拍照保存失败");
      if (!Number.isSafeInteger(response.id) || response.id <= 0 || !(response.size_bytes > 0)) {
        throw new Error("服务端未确认照片已保存");
      }
      beep("ok");
      return response;
    });
  }

  function setOverlay(patch) {
    Object.assign(state.overlay, patch || {});
    const session = state.recording;
    if (session && state.overlay.tracking === session.tracking && state.overlay.owner === session.overlay.owner) {
      Object.assign(session.overlay, state.overlay);
    }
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
    isRecording,
    isReady,
    activeVideoId: (meta) => {
      const session = state.recording;
      return isRecording() && !session.error && !session.stopping && (!meta || matchesRecording(session, meta))
        ? session.id
        : null;
    },
  };
})();
