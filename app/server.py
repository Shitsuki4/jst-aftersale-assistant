# -*- coding: utf-8 -*-
"""
聚水潭售后收货助手 —— 本地服务端（纯 Python 标准库 ThreadingHTTPServer + SQLite）。
启动方式：python app/server.py [--port 18765] [--no-browser]
"""
import argparse
import base64
import csv
import io
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import runtime_env  # noqa: E402
from jst_client import (  # noqa: E402
    ApiError,
    CaptchaError,
    JstAfterSaleClient,
    LoginError,
    SessionExpired,
)
from login_memory import LoginMemory  # noqa: E402
from store import Store  # noqa: E402

WEB_DIR = os.path.join(runtime_env.bundle_dir(), "web")
DATA_DIR = os.path.join(runtime_env.data_root(), "data")
VIDEO_DIR = os.path.join(runtime_env.data_root(), "videos")

os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(VIDEO_DIR, exist_ok=True)

STORE = Store(os.path.join(DATA_DIR, "receiving.db"))
CLIENT = JstAfterSaleClient()
MEMORY = LoginMemory(DATA_DIR, STORE)
VIDEO_WRITE_LOCK = threading.Lock()


def _safe_filename(text: str, fallback: str = "manual") -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip())
    cleaned = cleaned.strip("._")[:80]
    return cleaned or fallback


def _disk_free_gb(path: str) -> float:
    try:
        usage = shutil.disk_usage(path)
        return round(usage.free / (1024 ** 3), 2)
    except Exception:
        return -1.0


def _try_restore_session() -> dict:
    if CLIENT.logged_in:
        return {"restored": True, "msg": ""}
    cookies = MEMORY.read()
    if not cookies:
        return {"restored": False, "msg": ""}
    probe = JstAfterSaleClient(timeout=10)
    try:
        probe.adopt_cookies(cookies)
        probe.verify_session()
    except SessionExpired:
        MEMORY.forget()
        return {"restored": False, "msg": "上次保存的登录已失效，请重新登录"}
    except Exception:
        return {"restored": False, "msg": "暂时无法校验保存的登录，请检查网络或手动登录"}
    CLIENT.adopt_cookies(probe.cookies)
    CLIENT.uname = probe.uname
    CLIENT.coname = probe.coname
    return {"restored": True, "msg": ""}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 仅记录错误，避免高频分片上传刷屏
        pass

    def _send_bytes(self, status: int, data: bytes, ctype: str, extra_headers: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _json(self, obj: dict, status: int = 200):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8")

    def _ok(self, **kw):
        d = {"ok": True}
        d.update(kw)
        self._json(d, 200)

    def _err(self, msg: str, status: int = 200, **kw):
        d = {"ok": False, "msg": str(msg)}
        d.update(kw)
        self._json(d, status)

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return b""
        return self.rfile.read(length)

    def _read_json(self) -> dict:
        raw = self._read_body()
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _query(self) -> dict:
        parsed = urllib.parse.urlparse(self.path)
        return {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}

    # ================================================================ 静态文件
    def _serve_static(self, rel_path: str):
        if rel_path in ("", "/"):
            rel_path = "/index.html"
        rel_path = rel_path.lstrip("/")
        full = os.path.abspath(os.path.join(WEB_DIR, rel_path))
        if not full.startswith(os.path.abspath(WEB_DIR)) or not os.path.isfile(full):
            self._send_bytes(404, b"Not Found", "text/plain; charset=utf-8")
            return
        ctype, _ = mimetypes.guess_type(full)
        if full.endswith(".js"):
            ctype = "application/javascript; charset=utf-8"
        elif full.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif full.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        elif full.endswith(".svg"):
            ctype = "image/svg+xml"
        with open(full, "rb") as f:
            data = f.read()
        self._send_bytes(200, data, ctype or "application/octet-stream")

    def _serve_video_stream(self, video_id: int):
        clip = STORE.get_video(video_id)
        if not clip:
            self._send_bytes(404, b"Video not found", "text/plain; charset=utf-8")
            return
        full = os.path.abspath(os.path.join(VIDEO_DIR, clip["rel_path"]))
        if not full.startswith(os.path.abspath(VIDEO_DIR)) or not os.path.isfile(full):
            self._send_bytes(404, b"Video file missing", "text/plain; charset=utf-8")
            return
        file_size = os.path.getsize(full)
        ctype = clip.get("mime_type") or "video/webm"
        range_hdr = self.headers.get("Range")
        if range_hdr and range_hdr.startswith("bytes="):
            m = re.match(r"bytes=(\d*)-(\d*)", range_hdr)
            if m:
                start = int(m.group(1)) if m.group(1) else 0
                end = int(m.group(2)) if m.group(2) else file_size - 1
                end = min(end, file_size - 1)
                if start <= end < file_size:
                    length = end - start + 1
                    self.send_response(206)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    with open(full, "rb") as f:
                        f.seek(start)
                        remaining = length
                        while remaining > 0:
                            chunk = f.read(min(65536, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                    return

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(file_size))
        self.end_headers()
        with open(full, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # ================================================================ GET
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        q = self._query()

        try:
            if path == "/api/auth/state":
                restore_msg = ""
                if not CLIENT.logged_in and q.get("restore") != "0":
                    r = _try_restore_session()
                    restore_msg = r.get("msg", "")
                self._ok(
                    user=CLIENT.user_info(),
                    accounts=STORE.list_accounts(),
                    prefs=MEMORY.preferences(),
                    restore_msg=restore_msg,
                    video_dir=VIDEO_DIR,
                    disk_free_gb=_disk_free_gb(VIDEO_DIR),
                )
                return

            if path == "/api/auth/captcha":
                raw, ctype = CLIENT.validcode_image(q.get("account", ""))
                self._send_bytes(200, raw, ctype)
                return

            if path == "/api/partners":
                partners = CLIENT.get_partners()
                self._ok(partners=partners, default_owner=STORE.get_kv("last_owner_co_id", ""))
                return

            if path == "/api/owner/meta":
                owner = q.get("owner_co_id") or CLIENT.coid
                # 跨货主 2147483647 下用本仓拉取问题类型
                q_owner = CLIENT.coid if str(owner) == "2147483647" else owner
                shops = []
                questions = []
                try:
                    shops = CLIENT.get_shops(q_owner)
                except Exception:
                    pass
                try:
                    questions = CLIENT.get_questions(q_owner)
                except Exception:
                    pass
                STORE.set_kv("last_owner_co_id", str(owner))
                self._ok(shops=shops, questions=questions)
                return

            if path == "/api/receipts":
                rows = STORE.list_receipts(
                    keyword=q.get("keyword", ""),
                    date_from=q.get("from", ""),
                    date_to=q.get("to", ""),
                    limit=int(q.get("limit") or 200),
                )
                self._ok(rows=rows, stats=STORE.today_stats())
                return

            if path == "/api/receipts/export":
                rows = STORE.list_receipts(
                    keyword=q.get("keyword", ""),
                    date_from=q.get("from", ""),
                    date_to=q.get("to", ""),
                    limit=1000,
                )
                buf = io.StringIO()
                writer = csv.writer(buf)
                writer.writerow([
                    "收货时间", "操作员", "收货商家", "商家ID", "快递单号",
                    "单据类型", "原订单号(oId)", "线上单号(soId)", "售后类型", "快递公司",
                    "SKU编码", "商品名称", "规格", "正品数", "次品数", "入库总数",
                    "售后单号", "入库单号", "问题类型", "备注", "关联录像ID",
                ])
                for r in rows:
                    as_str = ",".join(str(x) for x in r.get("as_ids") or [])
                    io_str = ",".join(str(x) for x in r.get("io_ids") or [])
                    items = r.get("items") or [{}]
                    for it in items:
                        g = int(it.get("goodQty") or 0)
                        d = int(it.get("defectiveQty") or 0)
                        writer.writerow([
                            r["created_at"], r["operator"], r["owner_name"], r["owner_co_id"], r["tracking_no"],
                            "有信息件" if r["is_info_order"] else "无信息件",
                            r["order_oid"] or "", r["order_soid"], r["order_type"], r["lc_name"],
                            it.get("skuId", ""), it.get("name", ""), it.get("propertiesValue") or "",
                            g, d, g + d, as_str, io_str, r["question_type"], r["remark"],
                            r["video_id"] or "",
                        ])
                data = ("\ufeff" + buf.getvalue()).encode("utf-8")
                fname = f"aftersale_receipts_{time.strftime('%Y%m%d_%H%M%S')}.csv"
                self._send_bytes(
                    200,
                    data,
                    "text/csv; charset=utf-8",
                    {"Content-Disposition": f'attachment; filename="{fname}"'},
                )
                return

            if path == "/api/video/settings":
                self._ok(
                    settings=STORE.get_video_settings(),
                    video_dir=VIDEO_DIR,
                    disk_free_gb=_disk_free_gb(VIDEO_DIR),
                )
                return

            if path == "/api/videos":
                clips = STORE.list_videos(keyword=q.get("keyword", ""), limit=int(q.get("limit") or 200))
                photos = STORE.list_photos(tracking_no=q.get("keyword", ""), limit=100)
                self._ok(clips=clips, photos=photos, video_dir=VIDEO_DIR, disk_free_gb=_disk_free_gb(VIDEO_DIR))
                return

            if path == "/api/cmdcodes":
                self._ok(rows=STORE.list_command_codes())
                return

            if path == "/api/system/env":
                self._ok(env=runtime_env.env_status(), video_dir=VIDEO_DIR, disk_free_gb=_disk_free_gb(VIDEO_DIR))
                return

            if path == "/api/videos/stream":
                self._serve_video_stream(int(q.get("id") or 0))
                return

            if path == "/api/photos/file":
                pid = int(q.get("id") or 0)
                row = STORE.db.execute("SELECT * FROM photo_snap WHERE id=?", (pid,)).fetchone()
                if not row:
                    self._send_bytes(404, b"Photo not found", "text/plain; charset=utf-8")
                    return
                full = os.path.abspath(os.path.join(VIDEO_DIR, row["rel_path"]))
                if not full.startswith(os.path.abspath(VIDEO_DIR)) or not os.path.isfile(full):
                    self._send_bytes(404, b"File missing", "text/plain; charset=utf-8")
                    return
                with open(full, "rb") as f:
                    self._send_bytes(200, f.read(), "image/png")
                return

            if not path.startswith("/api/"):
                self._serve_static(path)
                return

            self._err("接口不存在", 404)
        except SessionExpired as e:
            self._err(str(e), session_expired=True)
        except (LoginError, ApiError) as e:
            self._err(str(e))
        except Exception as e:
            self._err(f"服务端异常：{e}")

    # ================================================================ POST
    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        q = self._query()

        try:
            # 流式上传录像分片（二进制）
            if path == "/api/video/chunk":
                vid = int(q.get("id") or 0)
                clip = STORE.get_video(vid)
                if not clip:
                    self._err("录像记录不存在")
                    return
                chunk = self._read_body()
                full = os.path.abspath(os.path.join(VIDEO_DIR, clip["rel_path"]))
                if not full.startswith(os.path.abspath(VIDEO_DIR)):
                    self._err("非法路径")
                    return
                with VIDEO_WRITE_LOCK:
                    os.makedirs(os.path.dirname(full), exist_ok=True)
                    with open(full, "ab") as f:
                        f.write(chunk)
                    size = os.path.getsize(full)
                STORE.update_video(vid, size_bytes=size)
                self._ok(id=vid, size_bytes=size)
                return

            body = self._read_json()

            if path == "/api/auth/login":
                try:
                    info = CLIENT.login(
                        body.get("account", ""),
                        body.get("password", ""),
                        verify_code=body.get("verify_code", ""),
                    )
                except CaptchaError as e:
                    self._err(str(e), need_captcha=True)
                    return
                warn = MEMORY.completed(
                    CLIENT,
                    {
                        "remember_account": bool(body.get("remember_account", True)),
                        "keep_signed_in": bool(body.get("keep_signed_in", False)),
                    },
                    account=body.get("account", ""),
                    kind="pw",
                )
                self._ok(user=info, warning=warn)
                return

            if path == "/api/auth/sms/send":
                res = CLIENT.sms_send(body.get("mobile", ""), suffix=body.get("suffix", ""))
                self._ok(**res)
                return

            if path == "/api/auth/sms/login":
                info = CLIENT.sms_login(
                    body.get("mobile", ""),
                    body.get("code", ""),
                    body.get("cid", ""),
                    suffix=body.get("suffix", ""),
                )
                warn = MEMORY.completed(
                    CLIENT,
                    {
                        "remember_account": bool(body.get("remember_account", True)),
                        "keep_signed_in": bool(body.get("keep_signed_in", False)),
                    },
                    account=body.get("mobile", ""),
                    kind="sms",
                )
                self._ok(user=info, warning=warn)
                return

            if path == "/api/auth/cookie":
                raw_cookie = (body.get("cookie") or "").strip()
                if not raw_cookie:
                    self._err("请粘贴有效的聚水潭 Cookie 字符串")
                    return
                probe = JstAfterSaleClient(timeout=12)
                probe.adopt_cookies(raw_cookie)
                info = probe.verify_session()
                CLIENT.adopt_cookies(probe.cookies)
                CLIENT.uname = probe.uname
                CLIENT.coname = probe.coname
                warn = MEMORY.completed(
                    CLIENT,
                    {
                        "remember_account": bool(body.get("remember_account", True)),
                        "keep_signed_in": bool(body.get("keep_signed_in", False)),
                    },
                    account=probe.cookies.get("u_lid", ""),
                    kind="cookie",
                )
                self._ok(user=info, warning=warn)
                return

            if path == "/api/auth/logout":
                CLIENT.logout()
                MEMORY.forget()
                self._ok()
                return

            if path == "/api/scan/tracking":
                owner = body.get("owner_co_id") or CLIENT.coid
                tracking_no = (body.get("tracking_no") or "").strip()
                res = CLIENT.search_tracking(tracking_no, owner)
                self._ok(**res)
                return

            if path == "/api/sku/catalog":
                owner = body.get("owner_co_id") or CLIENT.coid
                if str(owner) == "2147483647":
                    self._err("请先在顶部选择具体的收货商家，再搜索或添加无信息件商品")
                    return
                res = CLIENT.search_skus_catalog(
                    owner,
                    keyword=body.get("keyword", ""),
                    page=int(body.get("page") or 1),
                    page_size=int(body.get("page_size") or 50),
                )
                self._ok(**res)
                return

            if path == "/api/sku/resolve":
                owner = body.get("owner_co_id") or CLIENT.coid
                code = (body.get("code") or "").strip()
                if not code:
                    self._err("请扫描或输入商品 69 码 / 条码 / SKU 编码")
                    return
                if str(owner) == "2147483647":
                    self._err("请先选择具体的收货商家，再扫描添加无信息件商品")
                    return

                # 1. 优先按 69 码 / 主条码 / 辅助条码 / SKU 编码做服务端精确反查（支持全库与一码多品）
                exact_hits = CLIENT.lookup_by_barcode(owner, code)
                if len(exact_hits) == 1:
                    sku_id = str(exact_hits[0].get("sku_id") or "").strip()
                    items = CLIENT.query_skus_detail(owner, [sku_id])
                    if items:
                        # 补充保留条码信息，便于前端再次扫码直接本地累加
                        for it in items:
                            if not it.get("skuCode") and exact_hits[0].get("sku_code"):
                                it["skuCode"] = exact_hits[0].get("sku_code")
                            if not it.get("_sku_codes") and exact_hits[0].get("_sku_codes"):
                                it["_sku_codes"] = exact_hits[0].get("_sku_codes")
                        self._ok(mode="exact", items=items)
                        return

                if len(exact_hits) > 1:
                    self._ok(mode="candidates", candidates=exact_hits[:30])
                    return

                # 2. 兜底：直接用 scanning/query/skus 尝试按编码/别名解析
                direct_items = []
                try:
                    direct_items = CLIENT.query_skus_detail(owner, [code])
                except Exception:
                    direct_items = []
                if direct_items:
                    self._ok(mode="exact", items=direct_items)
                    return

                # 3. 模糊关键词检索（支持搜商品名片段）
                cat = CLIENT.search_skus_catalog(owner, keyword=code, page=1, page_size=50)
                rows = cat.get("rows") or []
                if len(rows) == 1:
                    sku_id = str(rows[0].get("sku_id") or "").strip()
                    items = CLIENT.query_skus_detail(owner, [sku_id])
                    if items:
                        self._ok(mode="exact", items=items)
                        return
                if len(rows) > 1:
                    self._ok(mode="candidates", candidates=rows[:30])
                    return

                self._err(f"在当前商家下未找到 69 码/条码/SKU「{code}」，可点击「搜索选品 (F3)」查看完整列表")
                return

            if path == "/api/sku/query":
                owner = body.get("owner_co_id") or CLIENT.coid
                sku_ids = body.get("sku_ids") or []
                if str(owner) == "2147483647":
                    self._err("请先选择具体的收货商家")
                    return
                items = CLIENT.query_skus_detail(owner, sku_ids)
                self._ok(items=items)
                return

            if path == "/api/scan/save":
                owner_id = int(body.get("owner_co_id") or 0)
                owner_name = (body.get("owner_name") or "").strip()
                tracking_no = (body.get("tracking_no") or "").strip()
                items = body.get("items") or []
                is_info_order = bool(body.get("is_info_order"))
                order_meta = body.get("order_meta") or {}
                question_type = (body.get("question_type") or "").strip() or None
                remark = body.get("remark")
                allow_repeat = bool(body.get("allow_repeat", False))
                video_id = body.get("video_id")

                res = CLIENT.save_goods(
                    owner_co_id=owner_id,
                    tracking_no=tracking_no,
                    items=items,
                    is_info_order=is_info_order,
                    order_meta=order_meta,
                    question_type=question_type,
                    remark=remark,
                    allow_repeat=allow_repeat,
                )

                total_good = sum(max(0, int(it.get("goodQty") or 0)) for it in items)
                total_defective = sum(max(0, int(it.get("defectiveQty") or 0)) for it in items)
                receipt_id = STORE.add_receipt(
                    {
                        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                        "operator": CLIENT.uname or CLIENT.uid,
                        "owner_co_id": owner_id,
                        "owner_name": owner_name,
                        "tracking_no": tracking_no,
                        "is_info_order": is_info_order,
                        "order_oid": order_meta.get("oId") or 0,
                        "order_soid": order_meta.get("soId") or "",
                        "order_type": order_meta.get("type") or "",
                        "lc_name": order_meta.get("lcName") or "",
                        "question_type": question_type or "",
                        "remark": remark or "",
                        "as_ids": res.get("asIds") or [],
                        "io_ids": res.get("ioIds") or [],
                        "no_info_as_id": res.get("noInfoAsId") or 0,
                        "message": res.get("message") or "",
                        "total_good": total_good,
                        "total_defective": total_defective,
                        "video_id": video_id,
                        "items": items,
                    }
                )
                self._ok(result=res, receipt_id=receipt_id, stats=STORE.today_stats())
                return

            if path == "/api/video/settings":
                cfg = STORE.save_video_settings(body)
                self._ok(settings=cfg, disk_free_gb=_disk_free_gb(VIDEO_DIR))
                return

            if path == "/api/video/start":
                tracking_no = (body.get("tracking_no") or "").strip()
                owner_co_id = int(body.get("owner_co_id") or 0)
                owner_name = (body.get("owner_name") or "").strip()
                order_soid = (body.get("order_soid") or "").strip()
                mime_type = (body.get("mime_type") or "video/webm").strip()
                ext = ".mp4" if "mp4" in mime_type.lower() else ".webm"
                day_dir = time.strftime("%Y-%m-%d")
                stamp = time.strftime("%Y%m%d_%H%M%S")
                safe_tk = _safe_filename(tracking_no, "manual")
                rel_path = os.path.join(day_dir, f"{stamp}_{safe_tk}{ext}").replace("\\", "/")
                full = os.path.join(VIDEO_DIR, day_dir, f"{stamp}_{safe_tk}{ext}")
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as f:
                    pass
                vid = STORE.create_video(tracking_no, owner_co_id, owner_name, order_soid, rel_path, mime_type)
                self._ok(id=vid, rel_path=rel_path, disk_free_gb=_disk_free_gb(VIDEO_DIR))
                return

            if path == "/api/video/finish":
                vid = int(body.get("id") or 0)
                clip = STORE.get_video(vid)
                if not clip:
                    self._err("录像记录不存在")
                    return
                full = os.path.abspath(os.path.join(VIDEO_DIR, clip["rel_path"]))
                size = os.path.getsize(full) if os.path.isfile(full) else 0
                STORE.update_video(
                    vid,
                    size_bytes=size,
                    duration_sec=float(body.get("duration_sec") or 0),
                    status="saved",
                    sku_summary=body.get("sku_summary"),
                    receipt_id=body.get("receipt_id"),
                )
                # 若本机存在 FFmpeg 组件，后台自动转码为通用 MP4（微信/钉钉/聚水潭售后举证直接可播）
                if full.lower().endswith(".webm") and runtime_env.find_ffmpeg():
                    def _bg_mp4(video_id=vid, src=full, old_rel=clip["rel_path"]):
                        mp4_path = runtime_env.transcode_webm_to_mp4(src)
                        if mp4_path and os.path.isfile(mp4_path):
                            new_rel = old_rel[:-5] + ".mp4"
                            STORE.update_video(
                                video_id,
                                size_bytes=os.path.getsize(mp4_path),
                                rel_path=new_rel,
                                mime_type="video/mp4",
                            )
                    threading.Thread(target=_bg_mp4, daemon=True).start()
                self._ok(id=vid, size_bytes=size, rel_path=clip["rel_path"])
                return

            if path == "/api/photo/save":
                data_url = body.get("image_data") or ""
                if "," in data_url:
                    data_url = data_url.split(",", 1)[1]
                raw = base64.b64decode(data_url)
                tracking_no = (body.get("tracking_no") or "").strip()
                owner_name = (body.get("owner_name") or "").strip()
                video_id = body.get("video_id")
                day_dir = time.strftime("%Y-%m-%d")
                stamp = time.strftime("%Y%m%d_%H%M%S")
                safe_tk = _safe_filename(tracking_no, "snap")
                rel_path = os.path.join(day_dir, "photos", f"{stamp}_{safe_tk}.png").replace("\\", "/")
                full = os.path.join(VIDEO_DIR, day_dir, "photos", f"{stamp}_{safe_tk}.png")
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as f:
                    f.write(raw)
                pid = STORE.add_photo(tracking_no, owner_name, rel_path, len(raw), video_id)
                self._ok(id=pid, rel_path=rel_path, size_bytes=len(raw))
                return

            if path == "/api/cmdcodes":
                try:
                    cid = STORE.save_command_code(body)
                except ValueError as e:
                    self._err(str(e))
                    return
                except Exception as e:
                    if "UNIQUE" in str(e).upper():
                        self._err(f"指令条码「{body.get('code', '')}」已存在，请换一个编码或编辑原规则")
                        return
                    raise
                self._ok(id=cid, rows=STORE.list_command_codes())
                return

            if path == "/api/system/open-folder":
                target = VIDEO_DIR
                sub = body.get("rel_path")
                if sub:
                    cand = os.path.abspath(os.path.join(VIDEO_DIR, sub))
                    if cand.startswith(os.path.abspath(VIDEO_DIR)) and os.path.exists(cand):
                        if os.name == "nt":
                            subprocess.Popen(["explorer", "/select,", cand])
                            self._ok()
                            return
                if os.name == "nt":
                    os.startfile(target)
                self._ok()
                return

            self._err("接口不存在", 404)
        except SessionExpired as e:
            self._err(str(e), session_expired=True)
        except (LoginError, ApiError) as e:
            self._err(str(e))
        except Exception as e:
            self._err(f"服务端异常：{e}")

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        q = self._query()
        if parsed.path == "/api/videos":
            vid = int(q.get("id") or 0)
            deleted = STORE.delete_video(vid)
            if deleted:
                full = os.path.abspath(os.path.join(VIDEO_DIR, deleted["rel_path"]))
                if full.startswith(os.path.abspath(VIDEO_DIR)) and os.path.isfile(full):
                    try:
                        os.remove(full)
                    except OSError:
                        pass
            self._ok()
            return
        if parsed.path == "/api/cmdcodes":
            cid = int(q.get("id") or 0)
            STORE.delete_command_code(cid)
            self._ok(rows=STORE.list_command_codes())
            return
        self._err("接口不存在", 404)


def pick_port(preferred: int = 18765) -> int:
    for port in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def open_app_window(url: str):
    edge_paths = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]
    for exe in edge_paths:
        if os.path.isfile(exe):
            try:
                subprocess.Popen([exe, f"--app={url}", "--window-size=1380,880"])
                return
            except Exception:
                pass
    webbrowser.open(url)


def main():
    parser = argparse.ArgumentParser(description="聚水潭售后收货助手")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    port = pick_port(args.port)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{port}/"
    print(f"[收货助手] 服务已启动：{url}", flush=True)
    print(f"[收货助手] 录像保存目录：{VIDEO_DIR}", flush=True)

    if not args.no_browser:
        threading.Timer(0.6, open_app_window, args=(url,)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
