// 聚水潭售后收货助手 · 主业务前端逻辑
(function () {
  const $ = (id) => document.getElementById(id);

  const S = {
    user: null,
    partners: [],
    ownerCoId: 0,
    ownerName: "",
    scanMode: "tracking", // 'tracking' | 'sku'
    trackingNo: "",
    isInfoOrder: false,
    orderMeta: null,
    items: [], // [{kId, skuId, iId, name, propertiesValue, qty, goodQty, defectiveQty, oiId, asIId, supplierId, supplierName, skuCode, bins, ...}]
    parcelVersion: 0,
    parcelBusy: false,
    lookupPending: false,
    lookupOwnerCoId: null,
    parcelVideoId: null,
    parcelPhotoIds: [],
    saveOutcomeUnknown: false,
    sessionVersion: 0,
    ownerMetaVersion: 0,
    smsCid: "",
    pickerRows: [],
    pickerSelected: new Set(),
    pickerTarget: "receive", // 'receive' | 'cmdcode'
    pickerOwnerId: 0,
    commandCodes: [],
    cmdDraftItems: [],
  };
  let recordingTail = Promise.resolve();

  function queueRecording(work) {
    const task = recordingTail.then(work);
    recordingTail = task.catch(() => {});
    return task;
  }

  async function api(path, body = null, method = null) {
    const sessionVersion = S.sessionVersion;
    const opts = { method: method || (body !== null ? "POST" : "GET"), headers: {} };
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(path, opts);
    const data = await resp.json();
    if (data.session_expired) {
      if (sessionVersion === S.sessionVersion) showLogin(data.msg || "登录态已失效，请重新登录");
      throw new Error(data.msg || "登录态已失效");
    }
    return data;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function flash(msg, kind = "ok") {
    const el = $("scan-flash");
    if (!el) return;
    el.className = "flash " + (msg ? kind : "");
    el.textContent = msg || "";
  }

  function setLoginTip(msg, ok = false) {
    const el = $("lg-tip");
    el.className = "login-tip" + (ok ? " ok" : "");
    el.textContent = msg || "";
  }

  // ==================== 登录 / 退出 ====================
  function showLogin(tip = "", stopCamera = true) {
    const wasSignedIn = Boolean(S.user);
    S.sessionVersion++;
    S.user = null;
    S.ownerCoId = 0;
    S.ownerName = "";
    clearCurrentParcel(false, true);
    $("app-shell").hidden = true;
    $("login-view").hidden = false;
    CamHub.showDock(false);
    setLoginTip(tip);
    if (wasSignedIn && stopCamera) {
      queueRecording(async () => {
        try {
          await CamHub.stopCameraOnly();
        } catch (err) {
          if (!S.user) setLoginTip(`${tip} ｜ 录像收尾失败：${err.message}`);
        } finally {
          clearParcelOverlay();
        }
      });
    }
  }

  async function enterApp(user) {
    const sessionVersion = ++S.sessionVersion;
    S.user = user;
    $("login-view").hidden = true;
    $("app-shell").hidden = false;
    $("who-chip").textContent = `${user.uname || user.uid} · ${user.coname || user.coid}`;
    setScanMode("tracking");
    await loadVideoSettings();
    await loadPartners();
    await loadCommandCodes();
    await refreshTodayStats();
    if (sessionVersion !== S.sessionVersion) return;
    if (CamHub.state.settings.show_preview) {
      CamHub.showDock(true);
    }
  }

  async function initAuth() {
    CamHub.initDockDrag();
    bindLoginEvents();
    bindAppEvents();

    const r = await api("/api/auth/state");
    if (r.prefs) {
      $("lg-remember").checked = Boolean(r.prefs.remember_account);
      $("lg-keep").checked = Boolean(r.prefs.keep_signed_in);
    }
    renderRememberedAccounts(r.accounts || []);
    if (r.user && r.user.logged_in) {
      await enterApp(r.user);
    } else {
      showLogin(r.restore_msg || "");
    }
  }

  function renderRememberedAccounts(list) {
    const wrap = $("lg-accounts");
    if (!list.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    wrap.innerHTML = list
      .map((a) => `<button type="button" class="acc-chip" data-acc="${esc(a.account)}">${esc(a.account)}</button>`)
      .join("");
    if (!$("lg-account").value && list[0]) {
      $("lg-account").value = list[0].account;
    }
    wrap.querySelectorAll(".acc-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("lg-account").value = btn.dataset.acc;
        $("lg-password").focus();
      });
    });
  }

  function refreshCaptcha() {
    const acc = $("lg-account").value.trim();
    $("lg-captcha-img").src = `/api/auth/captcha?account=${encodeURIComponent(acc)}&t=${Date.now()}`;
  }

  function bindLoginEvents() {
    // 切换登录 Tab
    document.querySelectorAll("#login-tabs .ltab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll("#login-tabs .ltab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".ltab-panel").forEach((p) => p.classList.remove("active"));
        tab.classList.add("active");
        const target = { pw: "form-pw", sms: "form-sms", cookie: "form-cookie" }[tab.dataset.lt];
        $(target).classList.add("active");
        setLoginTip("");
      });
    });

    $("lg-captcha-img").addEventListener("click", refreshCaptcha);

    // 账号密码登录
    $("form-pw").addEventListener("submit", async (e) => {
      e.preventDefault();
      setLoginTip("正在登录...", true);
      const btn = $("btn-pw-submit");
      btn.disabled = true;
      try {
        const res = await api("/api/auth/login", {
          account: $("lg-account").value.trim(),
          password: $("lg-password").value,
          verify_code: $("lg-captcha").value.trim(),
          remember_account: $("lg-remember").checked,
          keep_signed_in: $("lg-keep").checked,
        });
        if (!res.ok) {
          if (res.need_captcha) {
            $("lg-captcha-row").hidden = false;
            refreshCaptcha();
          }
          setLoginTip(res.msg || "登录失败");
          return;
        }
        $("lg-password").value = "";
        $("lg-captcha").value = "";
        $("lg-captcha-row").hidden = true;
        await enterApp(res.user);
        if (res.warning) flash(res.warning, "warn");
      } catch (err) {
        setLoginTip(err.message || "网络异常");
      } finally {
        btn.disabled = false;
      }
    });

    // 发送短信验证码
    let smsCountdown = 0;
    $("btn-sms-send").addEventListener("click", async () => {
      if (smsCountdown > 0) return;
      const mobile = $("sm-mobile").value.trim();
      if (!mobile) return setLoginTip("请输入手机号");
      setLoginTip("正在发送验证码...", true);
      try {
        const res = await api("/api/auth/sms/send", {
          mobile,
          suffix: $("sm-suffix").value.trim(),
        });
        if (!res.ok) return setLoginTip(res.msg || "发送失败");
        if (res.need_suffix) {
          $("sm-suffix-row").hidden = false;
          setLoginTip("该手机号匹配到账号，请输入手机号后两位并再次点击获取验证码");
          $("sm-suffix").focus();
          return;
        }
        S.smsCid = res.cid || "";
        setLoginTip("短信验证码已发送，请查收", true);
        smsCountdown = 60;
        const btn = $("btn-sms-send");
        btn.disabled = true;
        const t = setInterval(() => {
          smsCountdown--;
          btn.textContent = smsCountdown > 0 ? `${smsCountdown}s` : "获取验证码";
          if (smsCountdown <= 0) {
            clearInterval(t);
            btn.disabled = false;
          }
        }, 1000);
      } catch (err) {
        setLoginTip(err.message || "发送失败");
      }
    });

    // 短信登录
    $("form-sms").addEventListener("submit", async (e) => {
      e.preventDefault();
      setLoginTip("正在校验登录...", true);
      const btn = $("btn-sms-submit");
      btn.disabled = true;
      try {
        const res = await api("/api/auth/sms/login", {
          mobile: $("sm-mobile").value.trim(),
          code: $("sm-code").value.trim(),
          cid: S.smsCid,
          suffix: $("sm-suffix").value.trim(),
          remember_account: $("lg-remember").checked,
          keep_signed_in: $("lg-keep").checked,
        });
        if (!res.ok) return setLoginTip(res.msg || "登录失败");
        await enterApp(res.user);
      } catch (err) {
        setLoginTip(err.message || "登录失败");
      } finally {
        btn.disabled = false;
      }
    });

    // Cookie 导入登录
    $("form-cookie").addEventListener("submit", async (e) => {
      e.preventDefault();
      setLoginTip("正在验证 Cookie...", true);
      const btn = $("btn-ck-submit");
      btn.disabled = true;
      try {
        const res = await api("/api/auth/cookie", {
          cookie: $("ck-raw").value.trim(),
          remember_account: $("lg-remember").checked,
          keep_signed_in: $("lg-keep").checked,
        });
        if (!res.ok) return setLoginTip(res.msg || "Cookie 无效或已过期");
        $("ck-raw").value = "";
        await enterApp(res.user);
      } catch (err) {
        setLoginTip(err.message || "校验失败");
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ==================== 商家 / 货主加载 ====================
  async function loadPartners() {
    if (S.parcelBusy) return;
    const parcelVersion = S.parcelVersion;
    const sessionVersion = S.sessionVersion;
    const res = await api("/api/partners");
    if (S.parcelBusy || parcelVersion !== S.parcelVersion || sessionVersion !== S.sessionVersion) return;
    if (!res.ok) {
      flash(res.msg || "加载收货商家失败", "err");
      return;
    }
    S.partners = res.partners || [];
    const sel = $("owner-select");
    sel.innerHTML = S.partners
      .map((p) => `<option value="${p.coId}">${esc(p.coName)} (${p.coId === 2147483647 ? "全部" : p.coId})</option>`)
      .join("");

    const preferred = S.ownerCoId || res.default_owner || String(S.user?.coid || "");
    if (S.partners.some((p) => String(p.coId) === String(preferred))) {
      sel.value = String(preferred);
    } else if (S.partners.length > 1) {
      sel.value = String(S.partners[1].coId);
    }
    syncCmdOwnerOptions();
    await onOwnerChanged();
  }

  async function onOwnerChanged({ fromLookup = false } = {}) {
    const sel = $("owner-select");
    if (S.parcelBusy) {
      sel.value = String(S.ownerCoId);
      return;
    }
    const ownerCoId = Number(sel.value) || 0;
    const ownerChanged = ownerCoId !== S.ownerCoId;
    const keepNoInfo = S.trackingNo && !S.isInfoOrder && !S.items.length &&
      (S.ownerCoId === 2147483647 || (!S.parcelVideoId && !CamHub.activeVideoId(currentVideoMeta())));
    const finishPrevious = !fromLookup && ownerChanged && (S.lookupPending || S.trackingNo);
    S.ownerCoId = ownerCoId;
    const found = S.partners.find((p) => p.coId === S.ownerCoId);
    S.ownerName = found ? found.coName : String(S.ownerCoId);
    let evidenceTask;
    if (finishPrevious && !keepNoInfo) {
      clearCurrentParcel(true, true);
      setScanMode("tracking");
      const version = S.parcelVersion;
      flash("收货商家已变更，请重新扫描快递单号", "warn");
      evidenceTask = finishPreviousRecording(version).then((warning) => {
        if (warning && version === S.parcelVersion) flash(`收货商家已变更，请重新扫描快递单号 ｜ ${warning}`, "warn");
      });
    } else if (finishPrevious && keepNoInfo) {
      invalidateParcelWork();
      S.parcelVideoId = null;
      S.parcelPhotoIds = [];
      const version = S.parcelVersion;
      setLookupPending(true);
      evidenceTask = (async () => {
        try {
          const previousWarning = await finishPreviousRecording(version);
          if (version !== S.parcelVersion) return;
          const warning = await startParcelEvidence(version, "无信息件");
          if (version !== S.parcelVersion) return;
          const warnings = [previousWarning, warning].filter(Boolean);
          if (warnings.length) flash(warnings.join(" ｜ "), "warn");
        } finally {
          if (version === S.parcelVersion) setLookupPending(false);
        }
      })();
    } else if (!fromLookup && !CamHub.isRecording()) {
      CamHub.setOverlay({ owner: S.ownerName });
    }

    const metaVersion = ++S.ownerMetaVersion;
    const sessionVersion = S.sessionVersion;
    const qSel = $("question-select");
    if (ownerChanged) qSel.innerHTML = `<option value="">默认（不指定）</option>`;
    try {
      const meta = await api(`/api/owner/meta?owner_co_id=${ownerCoId}`);
      if (meta.ok && metaVersion === S.ownerMetaVersion && sessionVersion === S.sessionVersion) {
        const currentQuestion = qSel.value;
        qSel.innerHTML =
          `<option value="">默认（不指定）</option>` +
          (meta.questions || []).map((q) => `<option value="${esc(q)}">${esc(q)}</option>`).join("");
        if (currentQuestion) qSel.value = currentQuestion;
      }
    } catch {}
    await evidenceTask;
  }

  // ==================== 扫码核心逻辑 ====================
  function setScanMode(mode) {
    S.scanMode = mode;
    const isTk = mode === "tracking";
    $("mode-tracking").classList.toggle("active", isTk);
    $("mode-sku").classList.toggle("active", !isTk);
    const tag = $("scan-mode-tag");
    tag.textContent = isTk ? "快递单号" : "商品条码";
    tag.className = "scan-mode-tag " + (isTk ? "tracking" : "sku");
    const inp = $("scan-input");
    inp.className = "input input-scan " + (isTk ? "focus-tracking" : "focus-sku");
    inp.placeholder = isTk
      ? "请扫描或输入快递单号后按回车（自动匹配原单并启动录像）"
      : "请扫描商品条码或输入 SKU 编码按回车添加 / 核验数量";
    inp.focus();
    inp.select();
  }

  function updateParcelControls() {
    $("btn-save-goods").disabled = S.parcelBusy || S.lookupPending || S.saveOutcomeUnknown;
    $("btn-empty-parcel").disabled = $("btn-save-goods").disabled;
    for (const id of ["owner-select", "btn-refresh-partners", "btn-reset-current", "btn-reset-bottom", "btn-logout"]) {
      $(id).disabled = S.parcelBusy;
    }
  }

  function setLookupPending(pending) {
    S.lookupPending = pending;
    if (!pending) S.lookupOwnerCoId = null;
    updateParcelControls();
  }

  function setParcelBusy(busy) {
    S.parcelBusy = busy;
    updateParcelControls();
  }

  function invalidateParcelWork() {
    S.parcelVersion++;
    const picker = $("sku-modal");
    if (picker.open && S.pickerTarget === "receive") picker.close();
  }

  function clearParcelOverlay() {
    CamHub.setOverlay({ tracking: "", owner: S.ownerName, orderInfo: "", skuInfo: "" });
  }

  function clearCurrentParcel(keepFlash = false, keepOverlay = false) {
    invalidateParcelWork();
    S.saveOutcomeUnknown = false;
    setLookupPending(false);
    S.trackingNo = "";
    S.isInfoOrder = false;
    S.orderMeta = null;
    S.items = [];
    S.parcelVideoId = null;
    S.parcelPhotoIds = [];
    $("cur-tracking-pill").textContent = "当前单号：—";
    $("order-banner").hidden = true;
    $("remark-input").value = "";
    $("question-select").value = "";
    $("chk-allow-repeat").checked = false;
    $("scan-input").value = "";
    if (!keepOverlay) clearParcelOverlay();
    renderItems();
    if (!keepFlash) flash("");
  }

  function finishPreviousRecording(version) {
    return queueRecording(async () => {
      try {
        await CamHub.stopRecording({ reason: "switch" });
        return "";
      } catch (err) {
        return `上一段录像收尾失败：${err.message}`;
      } finally {
        if (version === S.parcelVersion) clearParcelOverlay();
      }
    });
  }

  function currentVideoMeta() {
    return {
      tracking_no: S.trackingNo,
      owner_co_id: S.ownerCoId,
      owner_name: S.ownerName,
      order_soid: S.orderMeta?.soId || "",
    };
  }

  async function stopCurrentRecording() {
    const version = S.parcelVersion;
    const parcelVideo = S.trackingNo ? CamHub.activeVideoId(currentVideoMeta()) : null;
    const stopped = await CamHub.stopRecording(parcelVideo ? { video_id: parcelVideo, sku_summary: buildSkuSummary() } : {});
    if (stopped && stopped === parcelVideo && version === S.parcelVersion) S.parcelVideoId = stopped;
    return stopped;
  }

  async function reconnectCamera() {
    if (S.parcelBusy || S.lookupPending) return false;
    setParcelBusy(true);
    try {
      await queueRecording(async () => {
        await stopCurrentRecording();
        await CamHub.startCamera();
      });
      return true;
    } finally {
      setParcelBusy(false);
    }
  }

  function startParcelEvidence(version, orderInfo) {
    return queueRecording(async () => {
      if (version !== S.parcelVersion) return "";
      CamHub.setOverlay({ tracking: S.trackingNo, owner: S.ownerName, orderInfo, skuInfo: buildSkuSummary() });
      if (!CamHub.state.settings.auto_record || !CamHub.isReady() || S.ownerCoId <= 0 || S.ownerCoId === 2147483647) return "";
      try {
        await CamHub.startRecording(currentVideoMeta());
        return "";
      } catch (err) {
        return `自动录像启动失败：${err.message}`;
      }
    });
  }

  async function resetCurrentParcel() {
    if (S.parcelBusy) return;
    const oldTracking = S.trackingNo;
    const hadItems = S.items.length;
    const hadPendingLookup = S.lookupPending;
    const oldVideoMeta = oldTracking ? currentVideoMeta() : null;
    let canceledRec = false;
    let warning = "";
    setParcelBusy(true);
    clearCurrentParcel(true, true);
    try {
      await queueRecording(async () => {
        const oldVideoId = oldVideoMeta && CamHub.activeVideoId(oldVideoMeta);
        if (oldVideoId) {
          canceledRec = await CamHub.cancelRecording({ video_id: oldVideoId });
        } else if (hadPendingLookup) {
          await CamHub.stopRecording({ reason: "switch" });
        }
        if (!CamHub.isRecording()) clearParcelOverlay();
      });
    } catch (err) {
      warning = ` ｜ 清理未入库录像失败：${err.message}`;
    } finally {
      setParcelBusy(false);
    }
    setScanMode("tracking");
    CamHub.beep("warn");
    if (oldTracking || hadItems || canceledRec || warning) {
      const recNote = canceledRec ? "，已停止并清理对应未入库录像" : "";
      flash(`↺ 已重置本单${oldTracking ? `（原单号 ${oldTracking}）` : ""}${recNote}，请重新扫描快递单号${warning}`, "warn");
    } else flash("已重置，请扫描快递单号", "ok");
  }

  async function handleTrackingScan(code) {
    const trackingNo = code.trim();
    if (!trackingNo || S.parcelBusy) return;
    const ownerCoId = S.lookupOwnerCoId ?? S.ownerCoId;
    clearCurrentParcel(true, true);
    const version = S.parcelVersion;
    setLookupPending(true);
    S.lookupOwnerCoId = ownerCoId;
    if (ownerCoId !== S.ownerCoId) {
      $("owner-select").value = String(ownerCoId);
      onOwnerChanged({ fromLookup: true });
    }
    flash(`正在查询快递单号 ${trackingNo}...`, "ok");
    const stoppedPrevious = finishPreviousRecording(version);
    try {
      const res = await api("/api/scan/tracking", {
        owner_co_id: ownerCoId,
        tracking_no: trackingNo,
      });
      const previousWarning = await stoppedPrevious;
      if (version !== S.parcelVersion) return;
      if (!res.ok) throw new Error(res.msg || "查询失败");

      let orderInfo;
      let message;
      let kind;

      if (res.matched && res.list && res.list.length > 0) {
        const entry = res.list[0];
        const ord = entry.order || {};
        const af = entry.afterSale || {};
        const matchedOwnerId = Number(entry.ownerCoId || 0);

        // 跨商家匹配命中时，自动切换到命中的具体货主
        if (matchedOwnerId && matchedOwnerId !== S.ownerCoId) {
          const sel = $("owner-select");
          if (![...sel.options].some((o) => Number(o.value) === matchedOwnerId)) {
            throw new Error("匹配的货主不在当前商家列表中，请刷新商家后重新扫描");
          }
          sel.value = String(matchedOwnerId);
          onOwnerChanged({ fromLookup: true });
        }
        if (S.ownerCoId <= 0 || S.ownerCoId === 2147483647) throw new Error("未能确定原单所属商家，请选择具体商家后重新扫描");

        S.isInfoOrder = true;
        S.orderMeta = {
          oId: ord.oId || 0,
          soId: ord.soId || "",
          asId: af.asId || 0,
          type: af.type || "拒收退货",
          lcName: af.lcName || "",
          shopId: ord.shopId || null,
          shopName: ord.shopName || "",
          receiverName: ord.receiverName || "",
          orderLabels: ord.labels || [],
          deliveryTime: ord.deliveryTime || "",
        };

        S.items = (entry.items || []).map((it) => {
          const q = Math.max(1, Number(it.currentQty || it.qty || 1));
          const defQ = Math.max(0, Number(it.defectiveQty || 0));
          return {
            ...it,
            goodQty: Math.max(0, q - defQ),
            defectiveQty: defQ,
          };
        });

        const banner = $("order-banner");
        banner.hidden = false;
        banner.className = "order-banner matched";
        banner.innerHTML = `
          <span class="badge badge-ok">✓ 已匹配原单（有信息件）</span>
          <span class="ob-item">原单号：<b class="mono">${esc(ord.oId)}</b></span>
          <span class="ob-item">线上单号：<b class="mono">${esc(ord.soId || "—")}</b></span>
          <span class="ob-item">类型：<b>${esc(af.type || "退货")}</b></span>
          <span class="ob-item">快递：<b>${esc(af.lcName || "—")}</b></span>
          <span class="ob-item">店铺：<b>${esc(ord.shopName || "—")}</b></span>
          <span class="ob-item">买家：<b>${esc(ord.receiverName || ord.shopBuyerId || "—")}</b></span>
        `;

        orderInfo = `原单:${ord.soId || ord.oId} (${af.type || "退货"})`;
        message = `匹配成功！共 ${S.items.length} 个 SKU（可核对正/次品数量后按 Ctrl+Enter 直接入库）`;
        kind = "ok";
      } else {
        // 无信息件
        S.isInfoOrder = false;
        S.orderMeta = null;
        S.items = [];

        const banner = $("order-banner");
        banner.hidden = false;
        banner.className = "order-banner noinfo";
        banner.innerHTML = `
          <span class="badge badge-warn">⚠ 未查到原订单（无信息件）</span>
          <span class="ob-item">快递单号：<b class="mono">${esc(trackingNo)}</b></span>
          <span class="ob-item">请直接在下方扫描商品条码 / SKU，或点「搜索选品 (F3)」批量选择多个 SKU 并设置正品/次品数</span>
        `;
        orderInfo = "无信息件";
        message = `单号 ${trackingNo} 为无信息件，请扫描商品条码/SKU 或点「搜索选品」添加商品`;
        kind = "warn";
      }
      S.trackingNo = trackingNo;
      $("cur-tracking-pill").textContent = `当前单号：${trackingNo}`;
      renderItems();
      const warning = await startParcelEvidence(version, orderInfo);
      if (version !== S.parcelVersion) return;
      CamHub.beep(kind);
      const warnings = [previousWarning, warning].filter(Boolean);
      flash([message, ...warnings].join(" ｜ "), warnings.length ? "warn" : kind);
      setScanMode("sku");
    } catch (err) {
      const warning = await stoppedPrevious;
      if (version !== S.parcelVersion) return;
      clearCurrentParcel(true);
      $("scan-input").value = trackingNo;
      setScanMode("tracking");
      CamHub.beep("err");
      flash([err.message || "查询快递单号出错", warning].filter(Boolean).join(" ｜ "), "err");
    } finally {
      if (version === S.parcelVersion) setLookupPending(false);
    }
  }

  let receiptSkuAction = null;
  let skuScanQueue = null;
  let pickerSession = null;
  const appliedAutoSaveCommands = new WeakMap();

  function receiptSkuPending() {
    return receiptSkuAction?.version === S.parcelVersion || skuScanQueue?.version === S.parcelVersion;
  }

  function receiptSkuAvailable() {
    return !S.parcelBusy && !S.lookupPending && !S.saveOutcomeUnknown;
  }

  function warnReceiptSkuUnavailable() {
    if (S.saveOutcomeUnknown) {
      return flash("本次入库结果尚未确认，请先到聚水潭核对", "warn");
    }
    flash("当前操作尚未完成，请稍后重试", "warn");
  }

  function canStartReceiptSkuAction(allowQueuedScans = false) {
    const actionPending = receiptSkuAction?.version === S.parcelVersion;
    const scansPending = skuScanQueue?.version === S.parcelVersion;
    if (receiptSkuAvailable() && !actionPending && (allowQueuedScans || !scansPending)) return true;
    warnReceiptSkuUnavailable();
    return false;
  }

  function startReceiptSkuAction() {
    return (receiptSkuAction = { version: S.parcelVersion });
  }

  function receiptSkuActionCurrent(action) {
    return receiptSkuAction === action && action.version === S.parcelVersion && receiptSkuAvailable();
  }

  function finishReceiptSkuAction(action) {
    if (receiptSkuAction === action) receiptSkuAction = null;
  }

  function skuIdOf(item) {
    return String(item.skuId ?? item.sku_id ?? "").trim();
  }

  function itemMatchesBarcode(it, codeLower) {
    if (skuIdOf(it).toLowerCase() === codeLower) return true;
    return [it.skuCode, it.sku_code, it._sku_codes, it.skuCodes].flat().some((value) =>
      String(value ?? "").split(/[,，;；|\s]+/).some((token) => token.toLowerCase() === codeLower)
    );
  }

  function uniqueSkuRows(rows) {
    const byId = new Map();
    for (const row of rows) {
      const sid = skuIdOf(row);
      if (sid && !byId.has(sid)) byId.set(sid, row);
    }
    return byId;
  }

  function asPickerRow(item) {
    return {
      sku_id: skuIdOf(item),
      name: item.name,
      properties_value: item.properties_value || item.propertiesValue,
      sku_code: item.sku_code || item.skuCode,
      _sku_codes: item._sku_codes || item.skuCodes,
    };
  }

  function localBarcodeMatches(code) {
    const key = code.toLowerCase();
    return S.items.filter((item) => itemMatchesBarcode(item, key));
  }

  function barcodePickerRows(localMatches, result = {}) {
    const rows = [...uniqueSkuRows([...(result.candidates || result.items || []), ...localMatches]).values()];
    return rows.length > 1 || result.mode === "candidates" ? rows.map(asPickerRow) : [];
  }

  function showBarcodeChoices(action, code, candidates) {
    finishReceiptSkuAction(action);
    CamHub.beep("warn");
    flash(`条码「${code}」对应多个商品，请在弹窗中选择具体 SKU`, "warn");
    return openSkuPicker(code, candidates);
  }

  async function handleSkuScan(code) {
    const kw = code.trim();
    if (!kw) return;

    const cmdRule = findCommandCode(kw);
    if (cmdRule) return executeCommandCode(cmdRule);

    if (!receiptSkuAvailable()) return warnReceiptSkuUnavailable();
    if (!S.trackingNo) {
      CamHub.beep("warn");
      flash("请先按 F1 扫描快递单号！", "warn");
      return setScanMode("tracking");
    }

    const version = S.parcelVersion;
    if (skuScanQueue?.version !== version) {
      if (!canStartReceiptSkuAction() || $("sku-modal").open) return;
      skuScanQueue = { version, tail: Promise.resolve() };
    }
    const queue = skuScanQueue;
    const scan = queue.tail.then(async () => {
      if (version !== S.parcelVersion) return;
      if (pickerSession?.singleChoice && $("sku-modal").open) await pickerSession.closed;
      if (version !== S.parcelVersion || !receiptSkuAvailable()) return;
      await resolveSkuScan(kw);
    });
    queue.tail = scan.catch(() => {});
    const tail = queue.tail;
    try {
      await scan;
    } finally {
      if (skuScanQueue === queue && queue.tail === tail) skuScanQueue = null;
    }
  }

  async function resolveSkuScan(kw) {
    const action = startReceiptSkuAction();
    flash(`正在按 69 码 / SKU 查询「${kw}」...`, "ok");
    try {
      // 即使当前清单只有一个命中，也要检查货主档案中的一码多品。
      const res = await api("/api/sku/resolve", { owner_co_id: S.ownerCoId, code: kw });
      if (!receiptSkuActionCurrent(action)) return;
      const candidates = barcodePickerRows(localBarcodeMatches(kw), res);
      if (candidates.length) return showBarcodeChoices(action, kw, candidates);
      if (!res.ok || res.mode !== "exact" || res.items?.length !== 1 || !skuIdOf(res.items[0])) {
        CamHub.beep("err");
        return flash(res.msg || "未找到该商品", "err");
      }
      mergeQueriedItems(res.items);
      const item = res.items[0];
      CamHub.beep("ok");
      flash(`匹配条码「${kw}」→ SKU「${skuIdOf(item)}」正品数 +1`, "ok");
    } catch (err) {
      if (!receiptSkuActionCurrent(action)) return;
      const candidates = barcodePickerRows(localBarcodeMatches(kw));
      if (candidates.length) return showBarcodeChoices(action, kw, candidates);
      CamHub.beep("err");
      flash(err.message || "查询商品失败", "err");
    } finally {
      finishReceiptSkuAction(action);
    }
  }

  function mergeQueriedItems(items) {
    applySkuChanges(items.map((item) => ({ item, goodQty: 1, defectiveQty: 0 })));
  }

  function applySkuChanges(changes) {
    const current = uniqueSkuRows(S.items);
    for (const { item, goodQty, defectiveQty } of changes) {
      const sid = skuIdOf(item);
      const existing = current.get(sid);
      if (existing) {
        existing.goodQty = (Number(existing.goodQty) || 0) + goodQty;
        existing.defectiveQty = (Number(existing.defectiveQty) || 0) + defectiveQty;
      } else {
        const added = { ...item, skuId: sid, goodQty, defectiveQty };
        S.items.push(added);
        current.set(sid, added);
      }
    }
    renderItems();
    CamHub.setOverlay({ skuInfo: buildSkuSummary() });
  }

  function buildSkuSummary() {
    return S.items
      .map((it) => `${it.skuId}(正${it.goodQty}/次${it.defectiveQty})`)
      .join(", ");
  }

  function renderItems() {
    const tbody = $("items-tbody");
    const empty = $("items-empty");
    $("item-list-count").textContent = String(S.items.length);

    let totalGood = 0, totalDefect = 0;
    for (const it of S.items) {
      totalGood += Math.max(0, Number(it.goodQty) || 0);
      totalDefect += Math.max(0, Number(it.defectiveQty) || 0);
    }
    $("cur-sku-cnt").textContent = String(S.items.length);
    $("cur-good-cnt").textContent = String(totalGood);
    $("cur-defect-cnt").textContent = String(totalDefect);
    $("cur-total-cnt").textContent = String(totalGood + totalDefect);

    if (!S.items.length) {
      tbody.innerHTML = "";
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    tbody.innerHTML = S.items
      .map((it, idx) => {
        const g = Math.max(0, Number(it.goodQty) || 0);
        const d = Math.max(0, Number(it.defectiveQty) || 0);
        const sub = g + d;
        return `
        <tr data-idx="${idx}">
          <td>
            <div class="sku-title">${esc(it.name || it.skuId)}</div>
            <div class="sku-sub mono">
              SKU: <b>${esc(it.skuId)}</b>
              ${it.propertiesValue ? ` · 规格: ${esc(it.propertiesValue)}` : ""}
              ${it.skuCode ? ` · 条码: ${esc(it.skuCode)}` : ""}
              ${it.bins ? ` · 仓位: ${esc(it.bins)}` : ""}
            </div>
          </td>
          <td class="mono">${S.isInfoOrder ? esc(it.qty ?? 0) : "—"}</td>
          <td>
            <div class="qty-ctl good">
              <button type="button" data-act="g-dec">−</button>
              <input type="number" min="0" value="${g}" data-act="g-inp">
              <button type="button" data-act="g-inc">+</button>
            </div>
          </td>
          <td>
            <div class="qty-ctl defect">
              <button type="button" data-act="d-dec">−</button>
              <input type="number" min="0" value="${d}" data-act="d-inp">
              <button type="button" data-act="d-inc">+</button>
            </div>
          </td>
          <td class="mono" style="font-weight:700;font-size:15px">${sub}</td>
          <td>
            <button type="button" class="btn btn-danger btn-sm" data-act="del">删除</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  // ==================== 搜索选品弹窗 ====================
  function pickerIsCurrent(session) {
    return session !== null && pickerSession === session && $("sku-modal").open && (
      session.target === "cmdcode" || (session.version === S.parcelVersion && receiptSkuAvailable())
    );
  }

  async function openSkuPicker(initialKw = "", presetRows = null, target = "receive") {
    if ($("sku-modal").open) return;
    if (target === "cmdcode" && receiptSkuPending()) {
      $("cmd-tip").textContent = "⚠ 正在处理收货扫码，请稍后重试";
      return;
    }
    if (target === "receive") {
      if (!canStartReceiptSkuAction(presetRows !== null)) return;
      if (!S.trackingNo) return flash("请先扫描快递单号，再搜索选品", "warn");
    }

    let targetOwnerId = S.ownerCoId;
    let targetOwnerName = S.ownerName;
    if (target === "cmdcode") {
      const chosen = Number($("cmd-owner")?.value || 0);
      if (chosen > 0) {
        targetOwnerId = chosen;
        const partner = S.partners.find((x) => x.coId === chosen);
        targetOwnerName = partner ? partner.coName : String(chosen);
      }
    }

    if (targetOwnerId === 2147483647 || targetOwnerId <= 0) {
      CamHub.beep("warn");
      const msg = target === "cmdcode"
        ? "请先在「适用收货商家」中选择具体货主（或在收货页先选定商家），再搜索商品"
        : "请先在上方「收货商家」中选择具体货主，再搜索选品";
      if (target === "cmdcode") $("cmd-tip").textContent = "⚠ " + msg;
      else flash(msg, "warn");
      return;
    }

    const dialog = $("sku-modal");
    const session = { target, version: S.parcelVersion, singleChoice: presetRows !== null, query: null };
    if (session.singleChoice) {
      session.closed = new Promise((resolve) => {
        function onClose() {
          if (pickerSession === session && dialog.open) return;
          dialog.removeEventListener("close", onClose);
          resolve();
        }
        dialog.addEventListener("close", onClose);
      });
    }
    pickerSession = session;
    S.pickerTarget = target;
    S.pickerOwnerId = targetOwnerId;
    S.pickerSelected.clear();
    const title = target === "cmdcode" ? "为指令码搜索并添加商品"
      : session.singleChoice ? "请选择条码对应的 SKU" : "搜索并添加商品";
    $("sku-modal-title").textContent = `${title} · ${targetOwnerName}`;
    $("btn-sku-modal-add").textContent = target === "cmdcode" ? "加入指令码商品列表" : "加入当前收货单";
    $("btn-sku-modal-add").disabled = false;
    $("sku-search-input").value = initialKw;
    $("sku-search-input").disabled = session.singleChoice;
    $("btn-sku-search").disabled = session.singleChoice;
    dialog.showModal();
    if (session.singleChoice) {
      renderPickerRows(presetRows);
      $("sku-modal-tbody").querySelector("input")?.focus();
    } else {
      $("sku-search-input").focus();
      await queryPickerCatalog(initialKw);
    }
  }

  async function queryPickerCatalog(kw) {
    const session = pickerSession;
    if (!pickerIsCurrent(session) || session.singleChoice || $("btn-sku-modal-add").disabled) return;
    const query = {};
    session.query = query;
    const current = () => pickerIsCurrent(session) && session.query === query;
    renderPickerRows([]);
    $("sku-modal-empty").textContent = "正在加载商品列表...";
    try {
      const res = await api("/api/sku/catalog", {
        owner_co_id: S.pickerOwnerId,
        keyword: kw,
        page: 1,
        page_size: 60,
      });
      if (!current()) return;
      if (!res.ok) {
        $("sku-modal-empty").textContent = res.msg || "加载失败";
        return;
      }
      renderPickerRows(res.rows || []);
    } catch (err) {
      if (current()) $("sku-modal-empty").textContent = err.message || "加载出错";
    }
  }

  function renderPickerRows(rows) {
    S.pickerRows = rows;
    const tbody = $("sku-modal-tbody");
    const empty = $("sku-modal-empty");
    if (!rows.length) {
      tbody.innerHTML = "";
      empty.hidden = false;
      empty.textContent = "未找到匹配商品";
      updatePickerSelectedText();
      return;
    }
    empty.hidden = true;
    tbody.innerHTML = rows
      .map((r) => {
        const sid = skuIdOf(r);
        const input = pickerSession.singleChoice ? 'type="radio" name="sku-choice"' : 'type="checkbox"';
        const checked = S.pickerSelected.has(sid) ? "checked" : "";
        return `
        <tr data-skuid="${esc(sid)}" style="cursor:pointer">
          <td><input ${input} ${checked} style="width:16px;height:16px;accent-color:var(--c-primary)"></td>
          <td class="mono" style="font-weight:700">${esc(sid)}</td>
          <td>${esc(r.name || "")}</td>
          <td>${esc(r.properties_value || "")}</td>
          <td class="mono">${esc([r.sku_code, r._sku_codes].filter(Boolean).join(" / "))}</td>
        </tr>`;
      })
      .join("");
    updatePickerSelectedText();
  }

  function updatePickerSelectedText() {
    $("sku-modal-selected").textContent = `已勾选 ${S.pickerSelected.size} 个商品`;
  }

  async function confirmSkuPicker() {
    const session = pickerSession;
    if (!pickerIsCurrent(session)) return;
    const skuIds = [...S.pickerSelected];
    if (!skuIds.length || (session.singleChoice && skuIds.length !== 1)) return;

    if (S.pickerTarget === "cmdcode") {
      for (const sid of skuIds) {
        const row = S.pickerRows.find((r) => skuIdOf(r) === sid) || {};
        const exist = S.cmdDraftItems.find((x) => x.skuId === sid);
        if (exist) {
          exist.goodQty = (Number(exist.goodQty) || 0) + 1;
        } else {
          S.cmdDraftItems.push({
            skuId: sid,
            name: row.name || "",
            propertiesValue: row.properties_value || "",
            goodQty: 1,
            defectiveQty: 0,
          });
        }
      }
      renderCmdDraftItems();
      $("sku-modal").close();
      CamHub.beep("ok");
      $("cmd-tip").textContent = `✓ 已添加 ${skuIds.length} 个商品到指令码列表，可分别调整正品数与次品数`;
      return;
    }

    if (!canStartReceiptSkuAction(session.singleChoice)) return;
    const action = startReceiptSkuAction();
    const btn = $("btn-sku-modal-add");
    btn.disabled = true;
    const current = () => pickerIsCurrent(session) && receiptSkuActionCurrent(action);
    try {
      const items = uniqueSkuRows(S.items);
      const missingIds = skuIds.filter((sid) => !items.has(sid));
      if (missingIds.length) {
        const res = await api("/api/sku/query", { owner_co_id: S.pickerOwnerId, sku_ids: missingIds });
        if (!current()) return;
        if (!res.ok) {
          CamHub.beep("err");
          return flash(res.msg || "获取商品明细失败", "err");
        }
        for (const [sid, item] of uniqueSkuRows(res.items || [])) items.set(sid, item);
      }
      if (skuIds.some((sid) => !items.has(sid))) {
        CamHub.beep("err");
        return flash("部分所选 SKU 未返回商品明细，请重试", "err");
      }
      mergeQueriedItems(skuIds.map((sid) => items.get(sid)));
      $("sku-modal").close();
      CamHub.beep("ok");
      flash(`已加入 ${skuIds.length} 个商品：${skuIds.join(", ")}`, "ok");
    } catch (err) {
      if (current()) flash(err.message || "添加失败", "err");
    } finally {
      finishReceiptSkuAction(action);
      if (pickerSession === session) btn.disabled = false;
    }
  }

  // ==================== 提交收货入库 ====================
  async function saveCurrentGoods() {
    if (S.parcelBusy || S.lookupPending) return false;
    if (S.saveOutcomeUnknown) {
      flash("该单的入库结果待核对，请先到聚水潭确认，请勿直接重试", "warn");
      return false;
    }
    if (receiptSkuPending() || ($("sku-modal").open && S.pickerTarget === "receive")) {
      flash("请先完成当前商品查询或选择，再提交入库", "warn");
      return false;
    }
    if (!S.trackingNo) {
      CamHub.beep("warn");
      flash("请先扫描快递单号", "warn");
      return false;
    }
    if (S.ownerCoId === 2147483647 || S.ownerCoId <= 0) {
      CamHub.beep("warn");
      flash("请先选择具体的收货商家，不能用「所有商家」直接提交入库", "warn");
      return false;
    }
    const validItems = S.items.filter((it) => (Number(it.goodQty) || 0) + (Number(it.defectiveQty) || 0) > 0);
    if (!validItems.length) {
      CamHub.beep("warn");
      flash("请至少添加 1 件数量大于 0 的商品", "warn");
      return false;
    }

    setParcelBusy(true);
    invalidateParcelWork();
    flash("正在提交聚水潭收货入库...", "ok");

    const sessionVersion = S.sessionVersion;
    const videoMeta = currentVideoMeta();
    const activeVid = CamHub.activeVideoId(videoMeta);
    const videoId = activeVid || S.parcelVideoId;
    const skuSummary = buildSkuSummary();
    const autoStop = CamHub.state.settings.auto_stop_on_save;
    const payload = {
      owner_co_id: S.ownerCoId,
      owner_name: S.ownerName,
      tracking_no: S.trackingNo,
      items: validItems,
      is_info_order: S.isInfoOrder,
      order_meta: S.orderMeta,
      question_type: $("question-select").value || null,
      remark: $("remark-input").value.trim(),
      allow_repeat: $("chk-allow-repeat").checked,
      video_id: videoId,
    };
    try {
      let res;
      try {
        res = await api("/api/scan/save", payload);
        if (typeof res?.ok !== "boolean") throw new Error("响应格式无效");
      } catch (err) {
        if (sessionVersion === S.sessionVersion) {
          S.saveOutcomeUnknown = true;
          CamHub.beep("warn");
          flash(`未收到明确的入库结果，请先到聚水潭核对，请勿直接重试${err.message ? ` ｜ ${err.message}` : ""}`, "warn");
        }
        return false;
      }
      if (sessionVersion !== S.sessionVersion) return true;
      if (!res.ok) {
        S.saveOutcomeUnknown = Boolean(res.outcome_unknown);
        const unknownMessage = "该单的入库结果待核对，请先到聚水潭确认，请勿直接重试";
        CamHub.beep(S.saveOutcomeUnknown ? "warn" : "err");
        flash(res.msg || (S.saveOutcomeUnknown ? unknownMessage : "入库提交失败"), S.saveOutcomeUnknown ? "warn" : "err");
        return false;
      }

      const d = res.result || {};
      const asStr = (d.asIds || []).join(", ");
      const ioStr = (d.ioIds || []).join(", ");
      const warnings = res.warning ? [res.warning] : [];
      if (autoStop && activeVid) {
        try {
          const stopped = await queueRecording(() => CamHub.stopRecording({ video_id: activeVid, sku_summary: skuSummary, receipt_id: res.receipt_id }));
          if (stopped !== activeVid) warnings.push("该单录像未能正常收尾，请查看录像库");
        } catch (err) {
          warnings.push(`录像收尾失败：${err.message}`);
          CamHub.beep("saved");
        }
      } else {
        CamHub.beep("saved");
      }

      if (sessionVersion !== S.sessionVersion) return true;
      updateTodayStats(res.stats);
      clearCurrentParcel(true, CamHub.isRecording());
      flash(
        [`✓ 入库成功！单号 ${payload.tracking_no} ｜ 售后单: [${asStr}] ｜ 入库单: [${ioStr}]`, d.message, ...warnings].filter(Boolean).join(" ｜ "),
        warnings.length ? "warn" : "ok"
      );
      setScanMode("tracking");
      return true;
    } finally {
      setParcelBusy(false);
    }
  }

  async function registerEmptyParcel() {
    if (S.parcelBusy || S.lookupPending || S.saveOutcomeUnknown) return;
    const trackingNo = S.trackingNo || (S.scanMode === "tracking" ? $("scan-input").value.trim() : "");
    if (!trackingNo) return flash("请先扫描或输入快递单号", "warn");
    if (S.ownerCoId <= 0) return flash("请选择收货商家，或选择「所有商家」登记为货主待确认", "warn");
    const owner = S.ownerCoId === 2147483647 ? "货主待确认" : S.ownerName;
    if (!confirm(`确认将快递单号 ${trackingNo}（${owner}）登记为空包？本次只保存本地记录，不提交聚水潭入库。`)) return;

    setParcelBusy(true);
    const sessionVersion = S.sessionVersion;
    const payload = {
      ...currentVideoMeta(),
      tracking_no: trackingNo,
      is_info_order: S.isInfoOrder,
      order_meta: S.orderMeta,
      remark: $("remark-input").value.trim(),
    };
    const warnings = [];
    try {
      await queueRecording(async () => {
        const activeVid = CamHub.activeVideoId(payload);
        if (!activeVid) return;
        try {
          await CamHub.stopRecording({ video_id: activeVid, sku_summary: "空包（仅登记）" });
        } catch (err) {
          warnings.push(`录像收尾失败：${err.message}`);
        } finally {
          if (sessionVersion === S.sessionVersion) S.parcelVideoId = activeVid;
        }
      });
      if (sessionVersion !== S.sessionVersion) return;
      const res = await api("/api/empty-parcels", { ...payload, photo_ids: S.parcelPhotoIds, video_id: S.parcelVideoId });
      if (sessionVersion !== S.sessionVersion) return;
      if (!res.ok) throw new Error(res.msg || "空包登记失败");
      if (res.warning) warnings.push(res.warning);
      const message = res.existing ? "该单已有本地空包记录" : "空包已登记到本地";
      clearCurrentParcel(true);
      setScanMode("tracking");
      CamHub.beep(warnings.length ? "warn" : "saved");
      flash([`${message}（${payload.tracking_no}），未提交入库`, ...warnings].join(" ｜ "), warnings.length ? "warn" : "ok");
    } catch (err) {
      if (sessionVersion === S.sessionVersion) flash([err.message || "空包登记失败", ...warnings].join(" ｜ "), "err");
    } finally {
      setParcelBusy(false);
    }
  }

  async function captureEvidencePhoto() {
    if (S.parcelBusy || S.lookupPending) return;
    const version = S.parcelVersion;
    const trackingNo = S.trackingNo;
    try {
      await queueRecording(async () => {
        if (version !== S.parcelVersion) return;
        const photo = await CamHub.capturePhoto();
        if (version !== S.parcelVersion) return;
        if (trackingNo) S.parcelPhotoIds.push(photo.id);
        flash(`📸 拍照存证已保存：${photo.rel_path}`, "ok");
      });
    } catch (err) {
      if (version === S.parcelVersion) flash(err.message, "warn");
    }
  }

  // ==================== 统计 / 记录 / 录像库 / 设置 ====================
  function updateTodayStats(st) {
    if (!st) return;
    $("top-stat-cnt").textContent = `今日 ${st.cnt || 0} 单`;
    $("top-stat-good").textContent = `正品 ${st.good || 0}`;
    $("top-stat-defect").textContent = `次品 ${st.defective || 0}`;
  }

  async function refreshTodayStats() {
    try {
      const res = await api("/api/receipts?limit=1");
      if (res.ok) updateTodayStats(res.stats);
    } catch {}
  }

  function recordFilters() {
    return new URLSearchParams({
      keyword: $("rq-keyword").value.trim(),
      from: $("rq-from").value,
      to: $("rq-to").value,
      record_type: $("rq-type").value,
    }).toString();
  }

  async function loadRecords() {
    const filters = recordFilters();
    const res = await api(`/api/receipts?${filters}&limit=300`);
    if (!res.ok || filters !== recordFilters()) return;
    updateTodayStats(res.stats);
    const rows = res.rows || [];
    const tbody = $("records-tbody");
    $("records-empty").hidden = rows.length > 0;
    tbody.innerHTML = rows
      .map((r) => {
        const itemsHtml = (r.items || [])
          .map(
            (it) =>
              `<div><span class="mono">${esc(it.skuId)}</span> ${esc(it.name || "")} ` +
              `<span class="badge badge-ok" style="height:20px">正 ${it.goodQty || 0}</span> ` +
              `${(it.defectiveQty || 0) > 0 ? `<span class="badge badge-danger" style="height:20px">次 ${it.defectiveQty}</span>` : ""}</div>`
          )
          .join("");
        const vBtn = r.video_id
          ? `<button type="button" class="btn btn-secondary btn-sm" data-play-vid="${r.video_id}">▶ 回放</button>`
          : "";
        const photoLinks = (r.photo_ids || []).map((id, index) =>
          `<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="/api/photos/file?id=${id}">照片 ${index + 1}</a>`
        ).join(" ");
        const recordLabel = r.is_empty_parcel ? "空包（仅登记）" : (r.is_info_order ? "有信息件" : "无信息件");
        const orderNo = r.order_soid || r.order_oid;
        const orderIds = r.is_empty_parcel ? "—" : `
          <div>售后: ${esc((r.as_ids || []).join(","))}</div>
          <div>入库: ${esc((r.io_ids || []).join(","))}</div>`;
        return `
        <tr>
          <td class="mono" style="white-space:nowrap">${esc(r.created_at)}</td>
          <td>${esc(r.owner_name || r.owner_co_id)}</td>
          <td class="mono" style="font-weight:700">${esc(r.tracking_no)}</td>
          <td>
            <span class="badge ${r.is_info_order && !r.is_empty_parcel ? "badge-ok" : "badge-warn"}">${recordLabel}</span>
            ${orderNo ? `<div class="sku-sub mono">${esc(orderNo)}</div>` : ""}
          </td>
          <td>${r.is_empty_parcel ? (esc(r.remark) || "—") : itemsHtml}</td>
          <td class="mono">${orderIds}</td>
          <td>${[vBtn, photoLinks].filter(Boolean).join(" ") || "—"}</td>
        </tr>`;
      })
      .join("");
  }

  async function loadVideos() {
    const kw = $("vq-keyword").value.trim();
    const res = await api(`/api/videos?keyword=${encodeURIComponent(kw)}`);
    if (!res.ok) return;
    const freeGb = res.disk_free_gb;
    const warnGb = Number(CamHub.state.settings.disk_warn_gb || 10);
    const badge = $("video-disk-badge");
    badge.textContent = freeGb >= 0 ? `磁盘剩余：${freeGb} GB` : "磁盘空间未知";
    badge.className = "badge " + (freeGb >= 0 && freeGb < warnGb ? "badge-danger" : "badge-ok");

    const clips = res.clips || [];
    $("videos-empty").hidden = clips.length > 0;
    $("videos-tbody").innerHTML = clips
      .map((c) => {
        const mb = (Number(c.size_bytes || 0) / (1024 * 1024)).toFixed(2);
        return `
        <tr>
          <td class="mono" style="white-space:nowrap">${esc(c.created_at)}</td>
          <td class="mono" style="font-weight:700">${esc(c.tracking_no || "手动录像")}</td>
          <td>
            <div>${esc(c.owner_name || "—")}</div>
            <div class="sku-sub">${esc(c.sku_summary || c.rel_path)}</div>
          </td>
          <td class="mono">${Number(c.duration_sec || 0).toFixed(1)}s<div class="sku-sub">${mb} MB</div>
            ${c.status === "interrupted" ? '<span class="badge badge-warn">录像中断</span>' : ""}
            ${c.status === "recording" ? '<span class="badge">未结束</span>' : ""}
          </td>
          <td style="white-space:nowrap">
            <button type="button" class="btn btn-primary btn-sm" data-vid-play="${c.id}" data-vid-title="${esc(c.tracking_no || c.rel_path)}" data-vid-meta="${esc(c.created_at + " · " + c.rel_path)}">▶ 播放</button>
            <button type="button" class="btn btn-ghost btn-sm" data-vid-loc="${esc(c.rel_path)}">📂</button>
            <button type="button" class="btn btn-danger btn-sm" data-vid-del="${c.id}">删</button>
          </td>
        </tr>`;
      })
      .join("");

    const photos = res.photos || [];
    const pg = $("photos-grid");
    if (!photos.length) {
      pg.innerHTML = `<div class="sku-sub">暂无抓拍照片</div>`;
    } else {
      pg.innerHTML = photos
        .map(
          (p) => `
          <div class="photo-card">
            <img src="/api/photos/file?id=${p.id}" alt="${esc(p.tracking_no)}" onclick="window.open(this.src,'_blank')">
            <div class="pc-cap"><b>${esc(p.tracking_no || "未绑定单号")}</b><br>${esc(p.created_at)}</div>
          </div>`
        )
        .join("");
    }
  }

  function playVideoById(vid, title = "", meta = "") {
    switchTab("videos");
    $("player-title").textContent = title ? `正在回放：${title}` : `正在回放录像 #${vid}`;
    $("player-meta").textContent = meta || "";
    const player = $("video-player");
    player.src = `/api/videos/stream?id=${vid}&t=${Date.now()}`;
    player.play().catch(() => {});
  }

  async function loadVideoSettings() {
    const res = await api("/api/video/settings");
    if (!res.ok) return;
    const cfg = res.settings || {};
    CamHub.applySettings(cfg);
    $("set-res").value = cfg.resolution || "1280x720";
    $("set-fps").value = String(cfg.fps || 24);
    $("set-rot").value = String(cfg.rotation || 0);
    $("set-disk-warn").value = String(cfg.disk_warn_gb || 10);
    $("set-mirror").checked = Boolean(cfg.mirror);
    $("set-auto-rec").checked = Boolean(cfg.auto_record);
    $("set-auto-stop").checked = Boolean(cfg.auto_stop_on_save);
    $("set-show-preview").checked = Boolean(cfg.show_preview);
    $("set-ov-time").checked = Boolean(cfg.overlay_time);
    $("set-ov-tracking").checked = Boolean(cfg.overlay_tracking);
    $("set-ov-owner").checked = Boolean(cfg.overlay_owner);
    $("set-ov-order").checked = Boolean(cfg.overlay_order);
    $("set-ov-sku").checked = Boolean(cfg.overlay_sku);
    $("set-sound").checked = Boolean(cfg.sound_enabled);
    $("set-volume").value = String(cfg.sound_volume ?? 70);
    $("set-volume-val").textContent = `${cfg.sound_volume ?? 70}%`;
    await refreshCameraList(cfg.camera_id);
  }

  async function refreshCameraList(selectedId = "") {
    const sel = $("set-camera");
    try {
      const cams = await CamHub.enumerateCameras();
      sel.innerHTML =
        `<option value="">默认摄像头</option>` +
        cams
          .map(
            (c, i) =>
              `<option value="${esc(c.deviceId)}">${esc(c.label || `摄像头 #${i + 1}`)}</option>`
          )
          .join("");
      if (selectedId) sel.value = selectedId;
    } catch {
      sel.innerHTML = `<option value="">默认摄像头</option>`;
    }
  }

  async function saveVideoSettings() {
    const patch = {
      camera_id: $("set-camera").value,
      resolution: $("set-res").value,
      fps: Number($("set-fps").value) || 24,
      rotation: Number($("set-rot").value) || 0,
      disk_warn_gb: Number($("set-disk-warn").value) || 10,
      mirror: $("set-mirror").checked,
      auto_record: $("set-auto-rec").checked,
      auto_stop_on_save: $("set-auto-stop").checked,
      show_preview: $("set-show-preview").checked,
      overlay_time: $("set-ov-time").checked,
      overlay_tracking: $("set-ov-tracking").checked,
      overlay_owner: $("set-ov-owner").checked,
      overlay_order: $("set-ov-order").checked,
      overlay_sku: $("set-ov-sku").checked,
      sound_enabled: $("set-sound").checked,
      sound_volume: Number($("set-volume").value) || 70,
    };
    const res = await api("/api/video/settings", patch);
    if (res.ok) {
      CamHub.applySettings(res.settings);
      $("settings-tip").textContent = "✓ 设置已保存（若修改了摄像头/分辨率，请点击「开启/重连摄像头」生效）";
      CamHub.beep("ok");
    }
  }

  // ==================== 指令码入库模块 ====================
  // 标准 Code 128B 编码表（107 项，纯 JS 生成可扫码 SVG）
  const C128_PATTERNS = [
    "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
    "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
    "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
    "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
    "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
    "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
    "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
    "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
    "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
    "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
    "114131","311141","411131","211412","211214","211232","2331112",
  ];

  function renderCode128Svg(text) {
    const str = String(text || "").trim();
    if (!str || /[^\x20-\x7e]/.test(str)) {
      return `<span class="sku-sub">（仅 ASCII 字符可生成 Code128 条码）</span>`;
    }
    const codes = [104]; // Start Code B
    let checksum = 104;
    for (let i = 0; i < str.length; i++) {
      const v = str.charCodeAt(i) - 32;
      codes.push(v);
      checksum += v * (i + 1);
    }
    codes.push(checksum % 103);
    codes.push(106); // Stop

    let x = 10;
    const bars = [];
    for (const c of codes) {
      const pat = C128_PATTERNS[c];
      for (let j = 0; j < pat.length; j++) {
        const w = Number(pat[j]) * 2;
        if (j % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${w}" height="48" fill="#111"/>`);
        x += w;
      }
    }
    const totalW = x + 10;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} 48" preserveAspectRatio="xMidYMid meet">${bars.join("")}</svg>`;
  }

  function findCommandCode(code) {
    const cl = String(code || "").trim().toLowerCase();
    return S.commandCodes.find((r) => r.enabled && String(r.code || "").trim().toLowerCase() === cl) || null;
  }

  async function executeCommandCode(rule) {
    if (!canStartReceiptSkuAction() || $("sku-modal").open) return;
    if (!S.trackingNo) {
      CamHub.beep("warn");
      flash(`已识别指令码「${rule.code}」，请先按 F1 扫描快递单号！`, "warn");
      return setScanMode("tracking");
    }

    const commandKey = String(rule.code || "").trim().toLowerCase();
    if (appliedAutoSaveCommands.get(S.items)?.has(commandKey)) {
      CamHub.beep("warn");
      return flash(`指令码「${rule.code}」的商品已加入，请按 Ctrl+Enter 重试入库`, "warn");
    }

    const trackingNo = S.trackingNo;
    const action = startReceiptSkuAction();
    try {
      const ruleOwner = Number(rule.owner_co_id) || 0;
      if (ruleOwner > 0 && ruleOwner !== S.ownerCoId) {
        const sel = $("owner-select");
        const canSelectOwner = S.ownerCoId === 2147483647 && !S.isInfoOrder && !S.items.length && !S.parcelVideoId
          && [...sel.options].some((option) => Number(option.value) === ruleOwner);
        if (!canSelectOwner) {
          CamHub.beep("warn");
          return flash(`指令码「${rule.code}」适用于指定商家，请切换至该商家后重新扫描快递单号`, "warn");
        }
        sel.value = String(ruleOwner);
        const ownerChange = onOwnerChanged();
        action.version = S.parcelVersion;
        await ownerChange;
        if (!receiptSkuActionCurrent(action) || S.trackingNo !== trackingNo || S.ownerCoId !== ruleOwner) return;
      }

      const owner = S.ownerCoId;
      if (owner === 2147483647 || owner <= 0) {
        CamHub.beep("warn");
        return flash(`指令码「${rule.code}」执行失败：请先在顶部选择具体的收货商家`, "warn");
      }

      flash(`⚡ 正在执行指令码「${rule.code}」${rule.name ? "（" + rule.name + "）" : ""}...`, "ok");
      const changes = [];
      const resolved = new Map();
      for (const entry of rule.items || []) {
        const code = skuIdOf(entry);
        const goodQty = Math.max(0, Number(entry.goodQty) || 0);
        const defectiveQty = Math.max(0, Number(entry.defectiveQty) || 0);
        if (!code || !Number.isSafeInteger(goodQty) || !Number.isSafeInteger(defectiveQty) || goodQty + defectiveQty <= 0) {
          CamHub.beep("err");
          return flash(`指令码「${rule.code}」包含无效的编码或数量，请检查指令码配置`, "err");
        }

        const key = code.toLowerCase();
        let item = resolved.get(key);
        if (!item) {
          const result = await api("/api/sku/resolve", { owner_co_id: owner, code });
          if (!receiptSkuActionCurrent(action)) return;
          const localMatches = localBarcodeMatches(key);
          if (!result.ok || result.mode !== "exact" || result.items?.length !== 1 || !skuIdOf(result.items[0])
              || barcodePickerRows(localMatches, result).length) {
            CamHub.beep("err");
            return flash(
              `指令码「${rule.code}」中的编码「${code}」在当前商家下未唯一匹配，请检查指令码配置`,
              "err"
            );
          }
          item = result.items[0];
          resolved.set(key, item);
        }
        changes.push({ item, goodQty, defectiveQty });
      }

      if (!changes.length) {
        CamHub.beep("err");
        return flash(`指令码「${rule.code}」未配置有效商品`, "err");
      }
      applySkuChanges(changes);
      const summary = changes.map(({ item, goodQty, defectiveQty }) =>
        `${skuIdOf(item)}×(正${goodQty}${defectiveQty ? "/次" + defectiveQty : ""})`
      ).join("、");

      if (rule.auto_save) {
        const items = S.items;
        const applied = appliedAutoSaveCommands.get(items) || new Set();
        applied.add(commandKey);
        appliedAutoSaveCommands.set(items, applied);
        finishReceiptSkuAction(action);
        flash(`⚡ 指令码「${rule.code}」已加载 ${summary}，正在自动入库...`, "ok");
        const saved = await saveCurrentGoods();
        if (!saved && !S.saveOutcomeUnknown && S.items === items) {
          flash(`${$("scan-flash").textContent || "入库未完成"} ｜ 商品已加入，请按 Ctrl+Enter 重试入库`, "err");
        }
      } else {
        CamHub.beep("ok");
        flash(`⚡ 指令码「${rule.code}」已填入：${summary}（核对后按 Ctrl+Enter 入库）`, "ok");
      }
    } catch (err) {
      if (receiptSkuActionCurrent(action)) {
        CamHub.beep("err");
        flash(err.message || `指令码「${rule.code}」执行失败`, "err");
      }
    } finally {
      finishReceiptSkuAction(action);
    }
  }

  function syncCmdOwnerOptions() {
    const sel = $("cmd-owner");
    if (!sel) return;
    const prev = sel.value || "0";
    sel.innerHTML =
      `<option value="0">通用（跟随当前所选商家）</option>` +
      S.partners
        .filter((p) => !p.isAll)
        .map((p) => `<option value="${p.coId}">${esc(p.coName)} (${p.coId})</option>`)
        .join("");
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  function renderCmdDraftItems() {
    const tbody = $("cmd-items-tbody");
    const empty = $("cmd-items-empty");
    if (!tbody || !empty) return;
    if (!S.cmdDraftItems.length) {
      tbody.innerHTML = "";
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    tbody.innerHTML = S.cmdDraftItems
      .map((it, i) => {
        const g = Math.max(0, Number(it.goodQty) || 0);
        const d = Math.max(0, Number(it.defectiveQty) || 0);
        return `
      <tr data-cidx="${i}">
        <td>
          <div class="sku-title">${esc(it.name || it.skuId)}</div>
          <div class="sku-sub mono">SKU: <b>${esc(it.skuId)}</b>${it.propertiesValue ? ` · 规格: ${esc(it.propertiesValue)}` : ""}</div>
        </td>
        <td>
          <div class="qty-ctl good">
            <button type="button" data-cact="g-dec">−</button>
            <input type="number" min="0" value="${g}" data-cf="goodQty">
            <button type="button" data-cact="g-inc">+</button>
          </div>
        </td>
        <td>
          <div class="qty-ctl defect">
            <button type="button" data-cact="d-dec">−</button>
            <input type="number" min="0" value="${d}" data-cf="defectiveQty">
            <button type="button" data-cact="d-inc">+</button>
          </div>
        </td>
        <td class="mono" style="font-weight:700;font-size:15px">${g + d}</td>
        <td>
          <button type="button" class="btn btn-danger btn-sm" data-cact="del">删除</button>
        </td>
      </tr>`;
      })
      .join("");
  }

  async function quickAddCmdItem() {
    const inp = $("cmd-quick-code");
    const code = (inp?.value || "").trim();
    if (!code) return;
    inp.value = "";

    const cmdOwnerId = Number($("cmd-owner")?.value || 0) || S.ownerCoId;
    // 若已选定具体商家，尝试自动按 69 码 / SKU 反查出标准 SKU 编码和名称
    if (cmdOwnerId > 0 && cmdOwnerId !== 2147483647) {
      try {
        const res = await api("/api/sku/resolve", { owner_co_id: cmdOwnerId, code });
        if (res.ok && res.mode === "exact" && res.items && res.items.length) {
          const q = res.items[0];
          const exist = S.cmdDraftItems.find((x) => x.skuId === q.skuId);
          if (exist) exist.goodQty = (Number(exist.goodQty) || 0) + 1;
          else S.cmdDraftItems.push({ skuId: q.skuId, name: q.name || "", propertiesValue: q.propertiesValue || "", goodQty: 1, defectiveQty: 0 });
          renderCmdDraftItems();
          CamHub.beep("ok");
          $("cmd-tip").textContent = `✓ 已识别并添加：${q.skuId}（${q.name || ""}）`;
          return;
        }
        if (res.ok && res.mode === "candidates" && res.candidates) {
          openSkuPicker(code, res.candidates, "cmdcode");
          return;
        }
      } catch {}
    }

    // 兜底：直接把输入的编码作为 SKU 加入（支持离线或跨商家通用规则）
    const exist = S.cmdDraftItems.find((x) => x.skuId.toLowerCase() === code.toLowerCase());
    if (exist) exist.goodQty = (Number(exist.goodQty) || 0) + 1;
    else S.cmdDraftItems.push({ skuId: code, name: "", propertiesValue: "", goodQty: 1, defectiveQty: 0 });
    renderCmdDraftItems();
    CamHub.beep("ok");
    $("cmd-tip").textContent = `✓ 已加入编码「${code}」，可调整正品数与次品数`;
  }

  function resetCmdForm() {
    $("cmd-edit-id").value = "0";
    $("cmd-form-title").textContent = "新建指令码入库规则";
    $("cmd-code").value = "";
    $("cmd-name").value = "";
    $("cmd-owner").value = "0";
    $("cmd-auto-save").checked = false;
    $("cmd-enabled").checked = true;
    $("btn-cmd-cancel").hidden = true;
    S.cmdDraftItems = [];
    renderCmdDraftItems();
  }

  async function loadCommandCodes() {
    const res = await api("/api/cmdcodes");
    if (!res.ok) return;
    S.commandCodes = res.rows || [];
    renderCmdTable();
  }

  function renderCmdTable() {
    const rows = S.commandCodes || [];
    $("cmd-count").textContent = String(rows.length);
    $("cmd-empty").hidden = rows.length > 0;
    $("cmd-tbody").innerHTML = rows
      .map((r) => {
        const itemsHtml = (r.items || [])
          .map(
            (it) =>
              `<span class="cmd-sku-chip mono"><b>${esc(it.skuId)}</b>${it.name ? ` (${esc(it.name)})` : ""} × ` +
              `<span class="c-ok">正${it.goodQty || 0}</span>` +
              `${(it.defectiveQty || 0) > 0 ? `/<span class="c-danger">次${it.defectiveQty}</span>` : ""}</span>`
          )
          .join("");
        return `
        <tr style="${r.enabled ? "" : "opacity:.55"}">
          <td>
            <div class="cmd-barcode-box">
              ${renderCode128Svg(r.code)}
              <b class="mono" style="font-size:14px">${esc(r.code)}</b>
            </div>
          </td>
          <td>
            <div style="font-weight:700">${esc(r.name || "—")}</div>
            <div class="sku-sub">${r.owner_co_id ? `限定商家：${esc(r.owner_name || r.owner_co_id)}` : "通用（跟随当前商家）"}</div>
          </td>
          <td>${itemsHtml}</td>
          <td>
            <span class="badge ${r.auto_save ? "badge-primary" : "badge-ok"}">${r.auto_save ? "扫后自动入库" : "扫后填入明细"}</span>
            <div class="sku-sub" style="margin-top:4px">${r.enabled ? "已启用" : "已停用"}</div>
          </td>
          <td style="white-space:nowrap">
            <button type="button" class="btn btn-secondary btn-sm" data-cmd-print="${r.id}">🖨 打印</button>
            <button type="button" class="btn btn-ghost btn-sm" data-cmd-edit="${r.id}">编辑</button>
            <button type="button" class="btn btn-danger btn-sm" data-cmd-del="${r.id}">删</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  async function saveCommandCodeForm() {
    const ownerSel = $("cmd-owner");
    const ownerId = Number(ownerSel.value) || 0;
    const ownerName = ownerId ? ownerSel.options[ownerSel.selectedIndex].textContent.replace(/\s*\(\d+\)$/, "") : "";
    const payload = {
      id: Number($("cmd-edit-id").value) || 0,
      code: $("cmd-code").value.trim(),
      name: $("cmd-name").value.trim(),
      owner_co_id: ownerId,
      owner_name: ownerName,
      items: S.cmdDraftItems,
      auto_save: $("cmd-auto-save").checked,
      enabled: $("cmd-enabled").checked,
    };
    const res = await api("/api/cmdcodes", payload);
    if (!res.ok) {
      $("cmd-tip").textContent = "✕ " + (res.msg || "保存失败");
      CamHub.beep("err");
      return;
    }
    S.commandCodes = res.rows || [];
    renderCmdTable();
    resetCmdForm();
    $("cmd-tip").textContent = `✓ 指令码「${payload.code}」已保存，在收货工作台 F2 扫码即可生效`;
    CamHub.beep("ok");
  }

  function printCommandCodes(list) {
    if (!list.length) return alert("没有可打印的指令码");
    const cards = list
      .map((r) => {
        const desc = (r.items || [])
          .map((it) => `${it.skuId} × 正${it.goodQty || 0}${it.defectiveQty ? "/次" + it.defectiveQty : ""}`)
          .join(" + ");
        return `
        <div class="pcard">
          <div class="ptitle">${esc(r.name || r.code)} ${r.auto_save ? "【自动入库】" : ""}</div>
          <div class="pbar">${renderCode128Svg(r.code)}</div>
          <div class="pcode">${esc(r.code)}</div>
          <div class="pdesc">${esc(desc)}</div>
        </div>`;
      })
      .join("");
    const w = window.open("", "_blank", "width=840,height=640");
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>打印指令条码</title>
      <style>
        body{font-family:"Microsoft YaHei",sans-serif;padding:20px;margin:0}
        .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
        .pcard{border:1.5px dashed #666;border-radius:10px;padding:14px;text-align:center;page-break-inside:avoid}
        .ptitle{font-size:15px;font-weight:700;margin-bottom:8px}
        .pbar svg{height:64px;max-width:100%}
        .pcode{font:700 18px Consolas,monospace;margin-top:4px;letter-spacing:1px}
        .pdesc{font-size:12.5px;color:#333;margin-top:6px}
      </style></head><body><div class="grid">${cards}</div>
      <script>window.onload=()=>window.print();<\/script></body></html>`);
    w.document.close();
  }

  // ==================== 导航与事件绑定 ====================
  const TAB_CRUMBS = {
    receive: "收货作业 / <b>售后扫码收货</b>",
    videos: "举证与单据 / <b>录像回看库</b>",
    cmdcodes: "举证与单据 / <b>指令码入库</b>",
    records: "举证与单据 / <b>收货记录与导出</b>",
    settings: "系统 / <b>摄像头与录像设置</b>",
  };

  function switchTab(tab) {
    document.querySelectorAll(".side-nav .tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll("main .view").forEach((v) => v.classList.toggle("active", v.dataset.view === tab));
    $("crumb").innerHTML = TAB_CRUMBS[tab] || tab;
    if (tab === "records") loadRecords();
    if (tab === "videos") loadVideos();
    if (tab === "cmdcodes") {
      syncCmdOwnerOptions();
      loadCommandCodes();
    }
    if (tab === "settings") {
      refreshCameraList(CamHub.state.settings.camera_id);
      loadEnvStatus();
    }
  }

  async function loadEnvStatus() {
    const box = $("env-status-box");
    if (!box) return;
    try {
      const res = await api("/api/system/env");
      if (!res.ok) return;
      const e = res.env || {};
      box.innerHTML = `
        <div><b>软件版本：</b><span class="mono">v${esc(e.version || "1.0.0")}</span>（${e.frozen ? "独立桌面程序" : "源码运行"}）</div>
        <div><b>WebView2 桌面运行时：</b>${e.webview2_available ? `<span class="badge badge-ok">✓ 已就绪 (${esc(e.webview2_version)})</span>` : `<span class="badge badge-danger">✕ 未检测到</span>`}</div>
        <div><b>FFmpeg 录像转码组件：</b>${e.ffmpeg_available ? `<span class="badge badge-ok">✓ 已就绪（自动转通用 MP4）</span> <span class="mono">${esc(e.ffmpeg_path)}</span>` : `<span class="badge badge-warn">未安装（当前以 WebM 格式保存）</span>`}</div>
        <div><b>录像保存目录：</b><span class="mono">${esc(res.video_dir || "")}</span>（磁盘剩余 <b>${esc(res.disk_free_gb)} GB</b>）</div>
      `;
    } catch {}
  }

  function bindAppEvents() {
    document.querySelectorAll(".side-nav .tab").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    $("btn-logout").addEventListener("click", async () => {
      if (S.parcelBusy) return;
      setParcelBusy(true);
      if (S.lookupPending) clearCurrentParcel(true, true);
      else invalidateParcelWork();
      let warning = "";
      try {
        await queueRecording(async () => {
          try {
            await stopCurrentRecording();
          } finally {
            await CamHub.stopCameraOnly();
          }
        });
      } catch (err) {
        warning = ` ｜ 录像收尾失败：${err.message}`;
      }
      try {
        const res = await api("/api/auth/logout", {});
        if (!res.ok) throw new Error(res.msg || "退出登录失败");
        clearParcelOverlay();
        showLogin(`已安全退出登录${warning}`, false);
      } catch (err) {
        if (S.user) flash(`${err.message}${warning}`, "err");
      } finally {
        setParcelBusy(false);
      }
    });

    $("owner-select").addEventListener("change", onOwnerChanged);
    $("btn-refresh-partners").addEventListener("click", loadPartners);

    $("mode-tracking").addEventListener("click", () => setScanMode("tracking"));
    $("mode-sku").addEventListener("click", () => setScanMode("sku"));
    $("btn-open-picker").addEventListener("click", () => openSkuPicker(""));
    $("btn-reset-current").addEventListener("click", resetCurrentParcel);
    $("btn-reset-bottom").addEventListener("click", resetCurrentParcel);

    // 扫码输入框回车
    $("scan-input").addEventListener("keydown", async (e) => {
      if (e.key !== "Enter" || e.ctrlKey || e.isComposing) return;
      e.preventDefault();
      if (S.parcelBusy || (S.lookupPending && S.scanMode === "sku")) return;
      const val = $("scan-input").value.trim();
      $("scan-input").value = "";
      if (!val) return;
      if (S.scanMode === "tracking") {
        await handleTrackingScan(val);
      } else {
        await handleSkuScan(val);
      }
    });

    // 全局快捷键：F1 物流单 / F2 商品条码 / F3 搜索选品 / Esc 重置本单 / Ctrl+Enter 提交入库
    window.addEventListener("keydown", (e) => {
      if ($("app-shell").hidden) return;
      if (e.key === "Escape") {
        if ($("sku-modal").open) return;
        const activeView = document.querySelector("main .view.active");
        if (activeView && activeView.dataset.view === "receive") {
          e.preventDefault();
          resetCurrentParcel();
        }
        return;
      }
      if (e.key === "F1") {
        e.preventDefault();
        switchTab("receive");
        setScanMode("tracking");
      } else if (e.key === "F2") {
        e.preventDefault();
        switchTab("receive");
        setScanMode("sku");
      } else if (e.key === "F3") {
        e.preventDefault();
        openSkuPicker("");
      } else if (e.ctrlKey && e.key === "Enter") {
        e.preventDefault();
        if (!e.repeat && !e.isComposing) saveCurrentGoods();
      }
    });

    // 商品表正/次品数量步进与删除
    $("items-tbody").addEventListener("click", (e) => {
      if (S.parcelBusy || S.lookupPending || S.saveOutcomeUnknown) return;
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const tr = btn.closest("tr");
      const idx = Number(tr.dataset.idx);
      const it = S.items[idx];
      if (!it) return;
      const act = btn.dataset.act;
      if (act === "g-dec") it.goodQty = Math.max(0, (Number(it.goodQty) || 0) - 1);
      if (act === "g-inc") it.goodQty = (Number(it.goodQty) || 0) + 1;
      if (act === "d-dec") it.defectiveQty = Math.max(0, (Number(it.defectiveQty) || 0) - 1);
      if (act === "d-inc") it.defectiveQty = (Number(it.defectiveQty) || 0) + 1;
      if (act === "del") S.items.splice(idx, 1);
      renderItems();
      CamHub.setOverlay({ skuInfo: buildSkuSummary() });
    });

    $("items-tbody").addEventListener("input", (e) => {
      const inp = e.target.closest("input[data-act]");
      if (!inp) return;
      const idx = Number(inp.closest("tr").dataset.idx);
      const it = S.items[idx];
      if (!it) return;
      if (S.parcelBusy || S.lookupPending || S.saveOutcomeUnknown) {
        inp.value = inp.dataset.act === "g-inp" ? it.goodQty : it.defectiveQty;
        return;
      }
      const val = Math.max(0, parseInt(inp.value || "0", 10) || 0);
      if (inp.dataset.act === "g-inp") it.goodQty = val;
      if (inp.dataset.act === "d-inp") it.defectiveQty = val;
      // 实时刷新汇总与当前行小计，避免重绘失焦
      const subCell = inp.closest("tr").children[4];
      if (subCell) subCell.textContent = String((it.goodQty || 0) + (it.defectiveQty || 0));
      let tg = 0, td = 0;
      S.items.forEach((x) => { tg += x.goodQty || 0; td += x.defectiveQty || 0; });
      $("cur-good-cnt").textContent = String(tg);
      $("cur-defect-cnt").textContent = String(td);
      $("cur-total-cnt").textContent = String(tg + td);
      CamHub.setOverlay({ skuInfo: buildSkuSummary() });
    });

    $("btn-save-goods").addEventListener("click", saveCurrentGoods);
    $("btn-empty-parcel").addEventListener("click", registerEmptyParcel);
    $("btn-snap-photo").addEventListener("click", captureEvidencePhoto);

    // 搜索选品弹窗事件
    $("btn-sku-search").addEventListener("click", () => queryPickerCatalog($("sku-search-input").value.trim()));
    $("sku-search-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        queryPickerCatalog($("sku-search-input").value.trim());
      }
    });
    $("sku-modal-tbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-skuid]");
      if (!tr || $("btn-sku-modal-add").disabled) return;
      const sid = tr.dataset.skuid;
      const chk = tr.querySelector("input");
      if (pickerSession.singleChoice) {
        S.pickerSelected.clear();
        chk.checked = true;
      } else if (e.target !== chk) {
        chk.checked = !chk.checked;
      }
      if (chk.checked) S.pickerSelected.add(sid);
      else S.pickerSelected.delete(sid);
      updatePickerSelectedText();
    });
    $("btn-sku-modal-add").addEventListener("click", confirmSkuPicker);
    $("btn-sku-modal-close").addEventListener("click", () => $("sku-modal").close());
    $("btn-sku-modal-cancel").addEventListener("click", () => $("sku-modal").close());

    // 侧栏与悬浮监控窗按钮
    $("btn-toggle-dock").addEventListener("click", () => {
      const dock = $("cam-dock");
      dock.hidden = !dock.hidden;
    });
    $("btn-goto-settings").addEventListener("click", () => switchTab("settings"));
    $("btn-cam-start-inline").addEventListener("click", async () => {
      try {
        if (await reconnectCamera()) await refreshCameraList(CamHub.state.settings.camera_id);
      } catch (err) {
        flash(err.message, "err");
      }
    });
    $("btn-cam-rec").addEventListener("click", async () => {
      if (S.parcelBusy || S.lookupPending) return;
      setParcelBusy(true);
      try {
        await queueRecording(async () => {
          if (!S.trackingNo) {
            await CamHub.stopRecording({ reason: "switch" });
            clearParcelOverlay();
          }
          await CamHub.startRecording(currentVideoMeta());
        });
      } catch (err) {
        flash(err.message, "err");
      } finally {
        setParcelBusy(false);
      }
    });
    const handleManualStopRec = async () => {
      if (S.parcelBusy || S.lookupPending) return;
      setParcelBusy(true);
      try {
        const vid = await queueRecording(stopCurrentRecording);
        if (vid) flash("■ 录像已手动终止并保存到本地录像库", "ok");
      } catch (err) {
        flash(`录像收尾失败：${err.message}`, "warn");
      } finally {
        setParcelBusy(false);
      }
    };
    $("btn-cam-stop").addEventListener("click", handleManualStopRec);
    $("btn-side-stop-rec").addEventListener("click", handleManualStopRec);
    $("btn-top-stop-rec").addEventListener("click", handleManualStopRec);
    window.addEventListener("camera-recording-error", (e) => {
      if (!S.user) return;
      flash(e.detail.msg, "warn");
      if (document.querySelector('main .view.active[data-view="videos"]')) loadVideos().catch(() => {});
    });

    // 指令码入库模块事件
    renderCmdDraftItems();
    $("btn-cmd-open-picker").addEventListener("click", () => openSkuPicker("", null, "cmdcode"));
    $("btn-cmd-quick-add").addEventListener("click", quickAddCmdItem);
    $("cmd-quick-code").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        quickAddCmdItem();
      }
    });
    $("cmd-items-tbody").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cact]");
      if (!btn) return;
      const idx = Number(btn.closest("tr").dataset.cidx);
      const it = S.cmdDraftItems[idx];
      if (!it) return;
      const act = btn.dataset.cact;
      if (act === "g-dec") it.goodQty = Math.max(0, (Number(it.goodQty) || 0) - 1);
      if (act === "g-inc") it.goodQty = (Number(it.goodQty) || 0) + 1;
      if (act === "d-dec") it.defectiveQty = Math.max(0, (Number(it.defectiveQty) || 0) - 1);
      if (act === "d-inc") it.defectiveQty = (Number(it.defectiveQty) || 0) + 1;
      if (act === "del") S.cmdDraftItems.splice(idx, 1);
      renderCmdDraftItems();
    });
    $("cmd-items-tbody").addEventListener("input", (e) => {
      const inp = e.target.closest("input[data-cf]");
      if (!inp) return;
      const tr = inp.closest("tr");
      const idx = Number(tr.dataset.cidx);
      const it = S.cmdDraftItems[idx];
      if (!it) return;
      it[inp.dataset.cf] = Math.max(0, parseInt(inp.value || "0", 10) || 0);
      const subCell = tr.children[3];
      if (subCell) subCell.textContent = String((it.goodQty || 0) + (it.defectiveQty || 0));
    });
    $("btn-cmd-save").addEventListener("click", saveCommandCodeForm);
    $("btn-cmd-cancel").addEventListener("click", () => {
      resetCmdForm();
      $("cmd-tip").textContent = "";
    });
    $("btn-cmd-print-all").addEventListener("click", () => {
      printCommandCodes(S.commandCodes.filter((r) => r.enabled));
    });
    $("cmd-tbody").addEventListener("click", async (e) => {
      const pBtn = e.target.closest("button[data-cmd-print]");
      if (pBtn) {
        const rule = S.commandCodes.find((r) => String(r.id) === pBtn.dataset.cmdPrint);
        if (rule) printCommandCodes([rule]);
        return;
      }
      const eBtn = e.target.closest("button[data-cmd-edit]");
      if (eBtn) {
        const rule = S.commandCodes.find((r) => String(r.id) === eBtn.dataset.cmdEdit);
        if (!rule) return;
        $("cmd-edit-id").value = String(rule.id);
        $("cmd-form-title").textContent = `编辑指令码规则：${rule.code}`;
        $("cmd-code").value = rule.code;
        $("cmd-name").value = rule.name || "";
        $("cmd-owner").value = String(rule.owner_co_id || 0);
        $("cmd-auto-save").checked = Boolean(rule.auto_save);
        $("cmd-enabled").checked = Boolean(rule.enabled);
        $("btn-cmd-cancel").hidden = false;
        S.cmdDraftItems = (rule.items || []).map((it) => ({
          skuId: it.skuId || "",
          name: it.name || "",
          propertiesValue: it.propertiesValue || "",
          goodQty: Number(it.goodQty) || 0,
          defectiveQty: Number(it.defectiveQty) || 0,
        }));
        renderCmdDraftItems();
        $("cmd-code").focus();
        return;
      }
      const dBtn = e.target.closest("button[data-cmd-del]");
      if (dBtn) {
        if (!confirm("确定删除该指令码规则吗？")) return;
        const res = await api(`/api/cmdcodes?id=${dBtn.dataset.cmdDel}`, null, "DELETE");
        if (res.ok) {
          S.commandCodes = res.rows || [];
          renderCmdTable();
        }
      }
    });
    $("btn-cam-snap").addEventListener("click", captureEvidencePhoto);

    // 录像库事件
    $("btn-vq-search").addEventListener("click", loadVideos);
    $("vq-keyword").addEventListener("keydown", (e) => { if (e.key === "Enter") loadVideos(); });
    $("btn-open-video-dir").addEventListener("click", () => api("/api/system/open-folder", {}));
    $("videos-tbody").addEventListener("click", async (e) => {
      const playBtn = e.target.closest("button[data-vid-play]");
      if (playBtn) {
        playVideoById(playBtn.dataset.vidPlay, playBtn.dataset.vidTitle, playBtn.dataset.vidMeta);
        return;
      }
      const locBtn = e.target.closest("button[data-vid-loc]");
      if (locBtn) {
        api("/api/system/open-folder", { rel_path: locBtn.dataset.vidLoc });
        return;
      }
      const delBtn = e.target.closest("button[data-vid-del]");
      if (delBtn) {
        if (!confirm("确定删除该条录像记录及本地视频文件吗？")) return;
        await api(`/api/videos?id=${delBtn.dataset.vidDel}`, null, "DELETE");
        loadVideos();
      }
    });

    // 记录与导出事件
    $("btn-rq-search").addEventListener("click", loadRecords);
    $("rq-type").addEventListener("change", loadRecords);
    $("rq-keyword").addEventListener("keydown", (e) => { if (e.key === "Enter") loadRecords(); });
    $("btn-rq-export").addEventListener("click", () => {
      window.location.href = `/api/receipts/export?${recordFilters()}`;
    });
    $("records-tbody").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-play-vid]");
      if (btn) playVideoById(btn.dataset.playVid);
    });

    // 设置页事件
    $("set-volume").addEventListener("input", () => {
      $("set-volume-val").textContent = `${$("set-volume").value}%`;
    });
    $("btn-enum-cams").addEventListener("click", async () => {
      try {
        if (!CamHub.isReady() && !(await reconnectCamera())) return;
        await refreshCameraList(CamHub.state.settings.camera_id);
        $("settings-tip").textContent = "已刷新摄像头设备列表";
      } catch (err) {
        $("settings-tip").textContent = err.message;
      }
    });
    $("btn-save-settings").addEventListener("click", saveVideoSettings);
    $("btn-refresh-env").addEventListener("click", loadEnvStatus);
    $("btn-test-cam").addEventListener("click", async () => {
      try {
        if (S.parcelBusy || S.lookupPending) return;
        await saveVideoSettings();
        CamHub.showDock(true);
        if (!(await reconnectCamera())) return;
        $("settings-tip").textContent = "✓ 摄像头预览已启动";
      } catch (err) {
        $("settings-tip").textContent = "摄像头启动失败：" + err.message;
      }
    });
  }

  window.addEventListener("DOMContentLoaded", initAuth);
})();
