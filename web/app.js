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
    smsCid: "",
    pickerRows: [],
    pickerSelected: new Set(),
    pickerTarget: "receive", // 'receive' | 'cmdcode'
    pickerOwnerId: 0,
    commandCodes: [],
    cmdDraftItems: [],
  };

  async function api(path, body = null, method = null) {
    const opts = { method: method || (body !== null ? "POST" : "GET"), headers: {} };
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(path, opts);
    const data = await resp.json();
    if (data.session_expired) {
      showLogin(data.msg || "登录态已失效，请重新登录");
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
  function showLogin(tip = "") {
    S.user = null;
    $("app-shell").hidden = true;
    $("login-view").hidden = false;
    CamHub.showDock(false);
    setLoginTip(tip);
  }

  async function enterApp(user) {
    S.user = user;
    $("login-view").hidden = true;
    $("app-shell").hidden = false;
    $("who-chip").textContent = `${user.uname || user.uid} · ${user.coname || user.coid}`;
    await loadVideoSettings();
    await loadPartners();
    await loadCommandCodes();
    await refreshTodayStats();
    if (CamHub.state.settings.show_preview) {
      CamHub.showDock(true);
    }
    setScanMode("tracking");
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
    const res = await api("/api/partners");
    if (!res.ok) {
      flash(res.msg || "加载收货商家失败", "err");
      return;
    }
    S.partners = res.partners || [];
    const sel = $("owner-select");
    sel.innerHTML = S.partners
      .map((p) => `<option value="${p.coId}">${esc(p.coName)} (${p.coId === 2147483647 ? "全部" : p.coId})</option>`)
      .join("");

    const preferred = res.default_owner || String(S.user?.coid || "");
    if (S.partners.some((p) => String(p.coId) === String(preferred))) {
      sel.value = String(preferred);
    } else if (S.partners.length > 1) {
      sel.value = String(S.partners[1].coId);
    }
    syncCmdOwnerOptions();
    await onOwnerChanged();
  }

  async function onOwnerChanged() {
    const sel = $("owner-select");
    S.ownerCoId = Number(sel.value) || 0;
    const found = S.partners.find((p) => p.coId === S.ownerCoId);
    S.ownerName = found ? found.coName : String(S.ownerCoId);
    CamHub.setOverlay({ owner: S.ownerName });

    try {
      const meta = await api(`/api/owner/meta?owner_co_id=${S.ownerCoId}`);
      if (meta.ok) {
        const qSel = $("question-select");
        const curQ = qSel.value;
        qSel.innerHTML =
          `<option value="">默认（不指定）</option>` +
          (meta.questions || []).map((q) => `<option value="${esc(q)}">${esc(q)}</option>`).join("");
        if (curQ) qSel.value = curQ;
      }
    } catch {}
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

  function clearCurrentParcel(keepFlash = false) {
    S.trackingNo = "";
    S.isInfoOrder = false;
    S.orderMeta = null;
    S.items = [];
    $("cur-tracking-pill").textContent = "当前单号：—";
    $("order-banner").hidden = true;
    $("remark-input").value = "";
    $("question-select").value = "";
    $("chk-allow-repeat").checked = false;
    $("scan-input").value = "";
    CamHub.setOverlay({ tracking: "", orderInfo: "", skuInfo: "" });
    renderItems();
    if (!keepFlash) flash("");
  }

  async function resetCurrentParcel() {
    const oldTracking = S.trackingNo;
    const hadItems = S.items.length;
    let canceledRec = false;
    if (CamHub.isRecording()) {
      canceledRec = await CamHub.cancelRecording();
    }
    clearCurrentParcel(true);
    setScanMode("tracking");
    CamHub.beep("warn");
    if (oldTracking || hadItems || canceledRec) {
      const recNote = canceledRec ? "，已停止并清理对应未入库录像" : "";
      flash(
        `↺ 已重置本单${oldTracking ? `（原单号 ${oldTracking}）` : ""}${recNote}，请重新扫描快递单号`,
        "warn"
      );
    } else {
      flash("已重置，请扫描快递单号", "ok");
    }
  }

  async function handleTrackingScan(code) {
    const trackingNo = code.trim();
    if (!trackingNo) return;
    flash(`正在查询快递单号 ${trackingNo}...`, "ok");

    // 扫描新单号时，若开启自动录像且摄像头已就绪，自动切段并按新单号开始录像
    CamHub.setOverlay({ tracking: trackingNo, owner: S.ownerName, orderInfo: "", skuInfo: "" });
    if (CamHub.state.settings.auto_record && CamHub.isReady()) {
      try {
        await CamHub.startRecording({
          tracking_no: trackingNo,
          owner_co_id: S.ownerCoId,
          owner_name: S.ownerName,
        });
      } catch (e) {
        flash("自动录像启动失败：" + e.message, "warn");
      }
    }

    try {
      const res = await api("/api/scan/tracking", {
        owner_co_id: S.ownerCoId,
        tracking_no: trackingNo,
      });
      if (!res.ok) {
        CamHub.beep("err");
        return flash(res.msg || "查询失败", "err");
      }

      S.trackingNo = trackingNo;
      $("cur-tracking-pill").textContent = `当前单号：${trackingNo}`;

      if (res.matched && res.list && res.list.length > 0) {
        const entry = res.list[0];
        const ord = entry.order || {};
        const af = entry.afterSale || {};
        const matchedOwnerId = Number(entry.ownerCoId || 0);

        // 跨商家匹配命中时，自动切换到命中的具体货主
        if (matchedOwnerId && matchedOwnerId !== S.ownerCoId) {
          const sel = $("owner-select");
          if ([...sel.options].some((o) => Number(o.value) === matchedOwnerId)) {
            sel.value = String(matchedOwnerId);
            await onOwnerChanged();
          }
        }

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

        CamHub.setOverlay({
          orderInfo: `原单:${ord.soId || ord.oId} (${af.type || "退货"})`,
          skuInfo: buildSkuSummary(),
        });
        renderItems();
        CamHub.beep("ok");
        flash(`匹配成功！共 ${S.items.length} 个 SKU（可核对正/次品数量后按 Ctrl+Enter 直接入库）`, "ok");
        setScanMode("sku");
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
        CamHub.setOverlay({ orderInfo: "无信息件", skuInfo: "" });
        renderItems();
        CamHub.beep("warn");
        flash(`单号 ${trackingNo} 为无信息件，请扫描商品条码/SKU 或点「搜索选品」添加商品`, "warn");
        setScanMode("sku");
      }
    } catch (err) {
      CamHub.beep("err");
      flash(err.message || "查询快递单号出错", "err");
    }
  }

  function itemMatchesBarcode(it, codeLower) {
    if (String(it.skuId || "").trim().toLowerCase() === codeLower) return true;
    const rawList = [];
    if (it.skuCode) rawList.push(it.skuCode);
    if (it.sku_code) rawList.push(it.sku_code);
    if (it._sku_codes) rawList.push(it._sku_codes);
    if (Array.isArray(it.skuCodes)) rawList.push(...it.skuCodes);
    else if (it.skuCodes) rawList.push(it.skuCodes);
    for (const v of rawList) {
      const tokens = String(v || "").split(/[,，;；|\s]+/);
      if (tokens.some((t) => t.trim().toLowerCase() === codeLower)) return true;
    }
    return false;
  }

  async function handleSkuScan(code) {
    const kw = code.trim();
    if (!kw) return;

    // 0. 优先匹配自定义指令码（如 RK-001 → 固定 [编码 × 数量]）
    const cmdRule = findCommandCode(kw);
    if (cmdRule) {
      await executeCommandCode(cmdRule);
      return;
    }

    if (!S.trackingNo) {
      CamHub.beep("warn");
      flash("请先按 F1 扫描快递单号！", "warn");
      return setScanMode("tracking");
    }

    // 1. 先检查当前清单中是否已有该 SKU / 69 码 / 辅助条码（直接 +1 正品）
    const kl = kw.toLowerCase();
    const hit = S.items.find((it) => itemMatchesBarcode(it, kl));
    if (hit) {
      hit.goodQty = (Number(hit.goodQty) || 0) + 1;
      renderItems();
      CamHub.setOverlay({ skuInfo: `${hit.skuId} 正:${hit.goodQty} 次:${hit.defectiveQty}` });
      CamHub.beep("ok");
      flash(`匹配条码「${kw}」→ SKU「${hit.skuId}」正品数 +1（当前 正:${hit.goodQty} / 次:${hit.defectiveQty}）`, "ok");
      return;
    }

    // 2. 向聚水潭服务端按 69 码 / 辅助条码 / SKU 精确反查
    flash(`正在按 69 码 / SKU 查询「${kw}」...`, "ok");
    try {
      const res = await api("/api/sku/resolve", {
        owner_co_id: S.ownerCoId,
        code: kw,
      });
      if (!res.ok) {
        CamHub.beep("err");
        return flash(res.msg || "未找到该商品", "err");
      }
      if (res.mode === "exact" && res.items && res.items.length) {
        // 把刚扫的 69 码记到该条目上，后续连扫同一个 69 码直接秒级本地累加无需再发请求
        for (const it of res.items) {
          if (!it.skuCode) it.skuCode = kw;
        }
        mergeQueriedItems(res.items);
        CamHub.beep("ok");
        flash(`匹配 69 码「${kw}」→ ${res.items.map((x) => `${x.skuId} (${x.name || ""})`).join(", ")}`, "ok");
        return;
      }
      if (res.mode === "candidates" && res.candidates) {
        CamHub.beep("warn");
        flash(`条码「${kw}」对应多个商品，请在弹窗中选择具体 SKU`, "warn");
        openSkuPicker(kw, res.candidates);
        return;
      }
    } catch (err) {
      CamHub.beep("err");
      flash(err.message || "查询商品失败", "err");
    }
  }

  function mergeQueriedItems(queriedList) {
    for (const q of queriedList) {
      const exist = S.items.find((x) => x.skuId === q.skuId);
      if (exist) {
        exist.goodQty = (Number(exist.goodQty) || 0) + 1;
      } else {
        S.items.push({
          ...q,
          goodQty: Math.max(1, Number(q.currentQty || 1)),
          defectiveQty: 0,
        });
      }
    }
    renderItems();
    const last = queriedList[queriedList.length - 1];
    if (last) {
      CamHub.setOverlay({ skuInfo: buildSkuSummary() });
    }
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
  async function openSkuPicker(initialKw = "", presetRows = null, target = "receive") {
    let targetOwnerId = S.ownerCoId;
    let targetOwnerName = S.ownerName;

    if (target === "cmdcode") {
      const cmdOwnerSel = $("cmd-owner");
      const chosen = Number(cmdOwnerSel?.value || 0);
      if (chosen > 0) {
        targetOwnerId = chosen;
        const p = S.partners.find((x) => x.coId === chosen);
        targetOwnerName = p ? p.coName : String(chosen);
      }
    }

    if (targetOwnerId === 2147483647 || targetOwnerId <= 0) {
      CamHub.beep("warn");
      const msg =
        target === "cmdcode"
          ? "请先在「适用收货商家」中选择具体货主（或在收货页先选定商家），再搜索商品"
          : "请先在上方「收货商家」中选择具体货主，再搜索选品";
      if (target === "cmdcode") $("cmd-tip").textContent = "⚠ " + msg;
      else flash(msg, "warn");
      return;
    }

    S.pickerTarget = target;
    S.pickerOwnerId = targetOwnerId;
    S.pickerSelected.clear();
    $("sku-modal-title").textContent =
      (target === "cmdcode" ? "为指令码搜索并添加商品" : "搜索并添加商品") + ` · ${targetOwnerName}`;
    $("btn-sku-modal-add").textContent = target === "cmdcode" ? "加入指令码商品列表" : "加入当前收货单";
    $("sku-search-input").value = initialKw;
    $("sku-modal").showModal();
    if (presetRows) {
      renderPickerRows(presetRows);
    } else {
      await queryPickerCatalog(initialKw);
    }
    $("sku-search-input").focus();
  }

  async function queryPickerCatalog(kw) {
    $("sku-modal-tbody").innerHTML = "";
    $("sku-modal-empty").hidden = false;
    $("sku-modal-empty").textContent = "正在加载商品列表...";
    try {
      const res = await api("/api/sku/catalog", {
        owner_co_id: S.pickerOwnerId || S.ownerCoId,
        keyword: kw,
        page: 1,
        page_size: 60,
      });
      if (!res.ok) {
        $("sku-modal-empty").textContent = res.msg || "加载失败";
        return;
      }
      renderPickerRows(res.rows || []);
    } catch (err) {
      $("sku-modal-empty").textContent = err.message || "加载出错";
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
        const sid = String(r.sku_id || "");
        const checked = S.pickerSelected.has(sid) ? "checked" : "";
        return `
        <tr data-skuid="${esc(sid)}" style="cursor:pointer">
          <td><input type="checkbox" ${checked} style="width:16px;height:16px;accent-color:var(--c-primary)"></td>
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
    const skuIds = [...S.pickerSelected];
    if (!skuIds.length) return;

    if (S.pickerTarget === "cmdcode") {
      for (const sid of skuIds) {
        const row = S.pickerRows.find((r) => String(r.sku_id || "") === sid) || {};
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

    const btn = $("btn-sku-modal-add");
    btn.disabled = true;
    try {
      const res = await api("/api/sku/query", {
        owner_co_id: S.pickerOwnerId || S.ownerCoId,
        sku_ids: skuIds,
      });
      if (!res.ok) {
        CamHub.beep("err");
        return flash(res.msg || "获取商品明细失败", "err");
      }
      mergeQueriedItems(res.items || []);
      $("sku-modal").close();
      CamHub.beep("ok");
      flash(`已批量加入 ${skuIds.length} 个商品：${skuIds.join(", ")}`, "ok");
    } catch (err) {
      flash(err.message || "添加失败", "err");
    } finally {
      btn.disabled = false;
    }
  }

  // ==================== 提交收货入库 ====================
  async function saveCurrentGoods() {
    if (!S.trackingNo) {
      CamHub.beep("warn");
      return flash("请先扫描快递单号", "warn");
    }
    if (S.ownerCoId === 2147483647 || S.ownerCoId <= 0) {
      CamHub.beep("warn");
      return flash("请先选择具体的收货商家，不能用「所有商家」直接提交入库", "warn");
    }
    const validItems = S.items.filter((it) => (Number(it.goodQty) || 0) + (Number(it.defectiveQty) || 0) > 0);
    if (!validItems.length) {
      CamHub.beep("warn");
      return flash("请至少添加 1 件数量大于 0 的商品", "warn");
    }

    const btn = $("btn-save-goods");
    btn.disabled = true;
    flash("正在提交聚水潭收货入库...", "ok");

    const activeVid = CamHub.activeVideoId();
    const skuSummary = buildSkuSummary();
    try {
      const res = await api("/api/scan/save", {
        owner_co_id: S.ownerCoId,
        owner_name: S.ownerName,
        tracking_no: S.trackingNo,
        items: validItems,
        is_info_order: S.isInfoOrder,
        order_meta: S.orderMeta,
        question_type: $("question-select").value || null,
        remark: $("remark-input").value.trim(),
        allow_repeat: $("chk-allow-repeat").checked,
        video_id: activeVid,
      });
      if (!res.ok) {
        CamHub.beep("err");
        return flash(res.msg || "入库提交失败", "err");
      }

      const d = res.result || {};
      const asStr = (d.asIds || []).join(", ");
      const ioStr = (d.ioIds || []).join(", ");
      const savedTracking = S.trackingNo;

      // 若勾选入库后自动结束录像，立即收尾并绑定 receipt_id
      if (CamHub.state.settings.auto_stop_on_save && CamHub.isRecording()) {
        await CamHub.stopRecording({ sku_summary: skuSummary, receipt_id: res.receipt_id });
      } else {
        CamHub.beep("saved");
      }

      updateTodayStats(res.stats);
      clearCurrentParcel(true);
      flash(
        `✓ 入库成功！单号 ${savedTracking} ｜ 售后单: [${asStr}] ｜ 入库单: [${ioStr}]${d.message ? " ｜ " + d.message : ""}`,
        "ok"
      );
      setScanMode("tracking");
    } catch (err) {
      CamHub.beep("err");
      flash(err.message || "提交入库异常", "err");
    } finally {
      btn.disabled = false;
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

  async function loadRecords() {
    const kw = $("rq-keyword").value.trim();
    const f = $("rq-from").value;
    const t = $("rq-to").value;
    const q = new URLSearchParams({ keyword: kw, from: f, to: t, limit: "300" });
    const res = await api(`/api/receipts?${q}`);
    if (!res.ok) return;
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
          : `<span style="color:var(--c-text-3)">—</span>`;
        return `
        <tr>
          <td class="mono" style="white-space:nowrap">${esc(r.created_at)}</td>
          <td>${esc(r.owner_name || r.owner_co_id)}</td>
          <td class="mono" style="font-weight:700">${esc(r.tracking_no)}</td>
          <td>
            <span class="badge ${r.is_info_order ? "badge-ok" : "badge-warn"}">${r.is_info_order ? "有信息件" : "无信息件"}</span>
            ${r.order_soid ? `<div class="sku-sub mono">${esc(r.order_soid)}</div>` : ""}
          </td>
          <td>${itemsHtml}</td>
          <td class="mono">
            <div>售后: ${esc((r.as_ids || []).join(","))}</div>
            <div class="sku-sub">入库: ${esc((r.io_ids || []).join(","))}</div>
          </td>
          <td>${vBtn}</td>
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
          <td class="mono">${Number(c.duration_sec || 0).toFixed(1)}s<div class="sku-sub">${mb} MB</div></td>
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
    if (!S.trackingNo) {
      CamHub.beep("warn");
      flash(`已识别指令码「${rule.code}」，请先按 F1 扫描快递单号！`, "warn");
      return setScanMode("tracking");
    }

    // 若指令码绑定了特定收货商家，自动切换
    if (rule.owner_co_id && Number(rule.owner_co_id) > 0 && Number(rule.owner_co_id) !== S.ownerCoId) {
      const sel = $("owner-select");
      if ([...sel.options].some((o) => Number(o.value) === Number(rule.owner_co_id))) {
        sel.value = String(rule.owner_co_id);
        await onOwnerChanged();
      }
    }

    if (S.ownerCoId === 2147483647 || S.ownerCoId <= 0) {
      CamHub.beep("warn");
      return flash(`指令码「${rule.code}」执行失败：请先在顶部选择具体的收货商家`, "warn");
    }

    flash(`⚡ 正在执行指令码「${rule.code}」${rule.name ? "（" + rule.name + "）" : ""}...`, "ok");
    const addedSummary = [];

    for (const cfgItem of rule.items || []) {
      const codeOrSku = String(cfgItem.skuId || "").trim();
      const addGood = Math.max(0, Number(cfgItem.goodQty) || 0);
      const addDef = Math.max(0, Number(cfgItem.defectiveQty) || 0);
      if (!codeOrSku || addGood + addDef <= 0) continue;

      // 先检查是否已在当前清单中
      const existing = S.items.find((it) => itemMatchesBarcode(it, codeOrSku.toLowerCase()));
      if (existing) {
        existing.goodQty = (Number(existing.goodQty) || 0) + addGood;
        existing.defectiveQty = (Number(existing.defectiveQty) || 0) + addDef;
        addedSummary.push(`${existing.skuId}×(正${addGood}${addDef ? "/次" + addDef : ""})`);
        continue;
      }

      // 通过 /api/sku/resolve 解析（支持指令码里填 SKU 编码或 69 码）
      const res = await api("/api/sku/resolve", {
        owner_co_id: S.ownerCoId,
        code: codeOrSku,
      });
      if (!res.ok || res.mode !== "exact" || !res.items || !res.items.length) {
        CamHub.beep("err");
        return flash(
          `指令码「${rule.code}」中的编码「${codeOrSku}」在当前商家下未唯一匹配，请检查指令码配置`,
          "err"
        );
      }
      const q = res.items[0];
      const existBySku = S.items.find((x) => x.skuId === q.skuId);
      if (existBySku) {
        existBySku.goodQty = (Number(existBySku.goodQty) || 0) + addGood;
        existBySku.defectiveQty = (Number(existBySku.defectiveQty) || 0) + addDef;
      } else {
        S.items.push({
          ...q,
          goodQty: addGood,
          defectiveQty: addDef,
        });
      }
      addedSummary.push(`${q.skuId}×(正${addGood}${addDef ? "/次" + addDef : ""})`);
    }

    renderItems();
    CamHub.setOverlay({ skuInfo: buildSkuSummary() });

    if (rule.auto_save) {
      flash(`⚡ 指令码「${rule.code}」已加载 ${addedSummary.join("、")}，正在自动入库...`, "ok");
      await saveCurrentGoods();
    } else {
      CamHub.beep("ok");
      flash(`⚡ 指令码「${rule.code}」已填入：${addedSummary.join("、")}（核对后按 Ctrl+Enter 入库）`, "ok");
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
      if (CamHub.isRecording()) await CamHub.stopRecording();
      CamHub.stopCameraOnly();
      await api("/api/auth/logout", {});
      showLogin("已安全退出登录");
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
      if (e.key !== "Enter") return;
      e.preventDefault();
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
        saveCurrentGoods();
      }
    });

    // 商品表正/次品数量步进与删除
    $("items-tbody").addEventListener("click", (e) => {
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
    $("btn-snap-photo").addEventListener("click", async () => {
      try {
        const r = await CamHub.capturePhoto();
        flash(`📸 拍照存证已保存：${r.rel_path}`, "ok");
      } catch (err) {
        flash(err.message, "warn");
      }
    });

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
      if (!tr) return;
      const sid = tr.dataset.skuid;
      const chk = tr.querySelector("input[type=checkbox]");
      if (e.target !== chk) chk.checked = !chk.checked;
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
        await CamHub.startCamera();
        await refreshCameraList(CamHub.state.settings.camera_id);
      } catch (err) {
        flash(err.message, "err");
      }
    });
    $("btn-cam-rec").addEventListener("click", async () => {
      try {
        await CamHub.startRecording({
          tracking_no: S.trackingNo,
          owner_co_id: S.ownerCoId,
          owner_name: S.ownerName,
          order_soid: S.orderMeta?.soId || "",
        });
      } catch (err) {
        flash(err.message, "err");
      }
    });
    const handleManualStopRec = async () => {
      await CamHub.stopRecording({ sku_summary: buildSkuSummary() });
      flash("■ 录像已手动终止并保存到本地录像库", "ok");
    };
    $("btn-cam-stop").addEventListener("click", handleManualStopRec);
    $("btn-side-stop-rec").addEventListener("click", handleManualStopRec);
    $("btn-top-stop-rec").addEventListener("click", handleManualStopRec);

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
    $("btn-cam-snap").addEventListener("click", async () => {
      try {
        const r = await CamHub.capturePhoto();
        flash(`📸 抓拍成功：${r.rel_path}`, "ok");
      } catch (err) {
        flash(err.message, "warn");
      }
    });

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
    $("rq-keyword").addEventListener("keydown", (e) => { if (e.key === "Enter") loadRecords(); });
    $("btn-rq-export").addEventListener("click", () => {
      const q = new URLSearchParams({
        keyword: $("rq-keyword").value.trim(),
        from: $("rq-from").value,
        to: $("rq-to").value,
      });
      window.location.href = `/api/receipts/export?${q}`;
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
        if (!CamHub.isReady()) await CamHub.startCamera();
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
        await saveVideoSettings();
        CamHub.showDock(true);
        await CamHub.startCamera();
        $("settings-tip").textContent = "✓ 摄像头预览已启动";
      } catch (err) {
        $("settings-tip").textContent = "摄像头启动失败：" + err.message;
      }
    });
  }

  window.addEventListener("DOMContentLoaded", initAuth);
})();
