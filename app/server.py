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
import math
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import runtime_env  # noqa: E402
from jst_client import (  # noqa: E402
    ApiError,
    ApiResultUnknown,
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


def _media_path(rel_path: str) -> Path:
    root = Path(VIDEO_DIR).resolve()
    full = (root / rel_path).resolve()
    if root not in full.parents:
        raise ValueError("非法举证文件路径")
    return full


def _create_media_file(tracking_no: str, extension: str, raw: bytes = b"") -> tuple[str, Path]:
    timestamp = time.localtime()
    folder = Path(time.strftime("%Y-%m-%d", timestamp))
    if extension == ".png":
        folder = folder / "photos"
    stamp = time.strftime("%Y%m%d_%H%M%S", timestamp)
    safe_tracking = _safe_filename(tracking_no, "snap" if extension == ".png" else "manual")
    rel_path = (folder / f"{stamp}_{safe_tracking}_{uuid.uuid4().hex}{extension}").as_posix()
    full = _media_path(rel_path)
    full.parent.mkdir(parents=True, exist_ok=True)
    media = full.open("xb")
    try:
        with media:
            media.write(raw)
    except OSError:
        full.unlink(missing_ok=True)
        raise
    return rel_path, full


def _transcode_video(video_id: int, full: Path, rel_path: str):
    converted = runtime_env.transcode_webm_to_mp4(str(full))
    if not converted:
        return
    output = Path(converted)
    with VIDEO_WRITE_LOCK:
        clip = STORE.get_video(video_id)
        if not clip or clip["rel_path"] != rel_path:
            output.unlink(missing_ok=True)
            return
        STORE.update_video(
            video_id, size_bytes=output.stat().st_size,
            rel_path=Path(rel_path).with_suffix(".mp4").as_posix(), mime_type="video/mp4",
        )
        try:
            full.unlink(missing_ok=True)
        except OSError:
            pass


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

    def _export_receipts(self, query: dict):
        rows = STORE.iter_receipts(
            keyword=query.get("keyword", ""),
            date_from=query.get("from", ""),
            date_to=query.get("to", ""),
            record_type=query.get("record_type", ""),
        )
        with tempfile.TemporaryFile() as data:
            with io.TextIOWrapper(data, encoding="utf-8-sig", newline="") as table, closing(rows):
                writer = csv.writer(table)
                writer.writerow([
                    "收货时间", "操作员", "收货商家", "商家ID", "快递单号",
                    "单据类型", "原订单号(oId)", "线上单号(soId)", "售后类型", "快递公司",
                    "SKU编码", "商品名称", "规格", "正品数", "次品数", "入库总数",
                    "售后单号", "入库单号", "问题类型", "备注", "关联录像ID",
                ])
                for receipt in rows:
                    empty_parcel = receipt["is_empty_parcel"]
                    order_label = "有信息件" if receipt["is_info_order"] else "无信息件"
                    if empty_parcel:
                        order_label = "空包（仅登记）"
                    as_ids = ",".join(str(x) for x in receipt["as_ids"])
                    io_ids = ",".join(str(x) for x in receipt["io_ids"])
                    for item in receipt["items"] or [{}]:
                        good = int(item.get("goodQty") or 0)
                        defective = int(item.get("defectiveQty") or 0)
                        writer.writerow([
                            receipt["created_at"], receipt["operator"], receipt["owner_name"],
                            "" if empty_parcel and receipt["owner_co_id"] == 2147483647 else receipt["owner_co_id"],
                            receipt["tracking_no"], order_label,
                            receipt["order_oid"] or "", receipt["order_soid"], receipt["order_type"], receipt["lc_name"],
                            item.get("skuId", ""), item.get("name", ""), item.get("propertiesValue") or "",
                            good, defective, good + defective, as_ids, io_ids, receipt["question_type"],
                            receipt["remark"], receipt["video_id"] or "",
                        ])
                table.flush()
                size = data.tell()
                data.seek(0)
                fname = f"aftersale_receipts_{time.strftime('%Y%m%d_%H%M%S')}.csv"
                self.send_response(200)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.end_headers()
                shutil.copyfileobj(data, self.wfile)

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
                    record_type=q.get("record_type", ""),
                )
                self._ok(rows=rows, stats=STORE.today_stats())
                return

            if path == "/api/receipts/export":
                self._export_receipts(q)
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
                row = STORE.get_photo(pid)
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
                chunk = self._read_body()
                if not chunk or len(chunk) != int(self.headers.get("Content-Length") or 0):
                    self._err("录像分片为空或未完整收到", 400)
                    return
                vid = int(q.get("id") or 0)
                offset = int(q.get("offset", "-1"))
                with VIDEO_WRITE_LOCK:
                    clip = STORE.get_video(vid)
                    if not clip:
                        self._err("录像记录不存在", 404)
                        return
                    if clip["status"] != "recording":
                        self._err("录像已经结束", 409)
                        return
                    full = _media_path(clip["rel_path"])
                    if not full.is_file() or offset != clip["size_bytes"] or offset != full.stat().st_size:
                        self._err("录像分片位置不一致", 409)
                        return
                    try:
                        with full.open("ab") as media:
                            media.write(chunk)
                    except OSError:
                        size = full.stat().st_size if full.is_file() else 0
                        STORE.update_video(vid, size_bytes=size, status="interrupted", recorded_size_bytes=size)
                        self._err("录像分片写入失败", 500)
                        return
                    size = full.stat().st_size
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

            if path == "/api/empty-parcels":
                tracking_no = (body.get("tracking_no") or "").strip()
                owner_id = body.get("owner_co_id")
                owner_name = (body.get("owner_name") or "").strip()
                photo_ids = body.get("photo_ids", [])
                video_id = body.get("video_id")
                if not tracking_no:
                    self._err("请先扫描快递单号")
                    return
                if type(owner_id) is not int or not 0 < owner_id <= 2**63 - 1:
                    self._err("请选择收货商家，或选择「所有商家」登记为货主待确认")
                    return
                if (
                    not isinstance(photo_ids, list)
                    or any(type(pid) is not int or not 0 < pid <= 2**63 - 1 for pid in photo_ids)
                    or (video_id is not None and (type(video_id) is not int or not 0 < video_id <= 2**63 - 1))
                ):
                    self._err("举证编号无效")
                    return

                order_meta = body.get("order_meta") or {}
                record = {
                    "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "operator": CLIENT.uname or CLIENT.uid,
                    "owner_co_id": owner_id,
                    "owner_name": "货主待确认" if owner_id == 2147483647 else owner_name,
                    "evidence_owner_name": owner_name,
                    "tracking_no": tracking_no,
                    "is_info_order": bool(body.get("is_info_order")),
                    "order_oid": int(order_meta.get("oId") or 0),
                    "order_soid": order_meta.get("soId") or "",
                    "order_type": order_meta.get("type") or "",
                    "lc_name": order_meta.get("lcName") or "",
                    "remark": (body.get("remark") or "").strip(),
                    "video_id": video_id,
                }
                receipt_id, existing, linked = STORE.register_empty_parcel(record, sorted(set(photo_ids)))
                self._ok(
                    receipt_id=receipt_id, existing=existing,
                    warning="" if linked else "部分举证未能关联，请在录像库按快递单号核对",
                )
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
                try:
                    video_id = int(str(body.get("video_id") or ""))
                except ValueError:
                    video_id = None
                if video_id is not None and not 0 < video_id <= 2**63 - 1:
                    video_id = None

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
                        "total_good": total_good,
                        "total_defective": total_defective,
                        "video_id": video_id,
                        "items": items,
                    },
                    pending=True,
                )

                try:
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
                except Exception as exc:
                    if isinstance(exc, (SessionExpired, LoginError, ApiError)) and not isinstance(exc, ApiResultUnknown):
                        try:
                            STORE.discard_pending_receipt(receipt_id)
                        except Exception:
                            pass  # Preserve the upstream rejection if local cleanup fails.
                        raise
                    self._err(
                        f"本次入库结果未能确认（本地编号 {receipt_id}），请先到聚水潭核对，勿直接重试",
                        outcome_unknown=True,
                        receipt_id=receipt_id,
                    )
                    return

                warnings = []
                try:
                    if not STORE.confirm_receipt(receipt_id, res):
                        warnings.append("本地收货记录已保存，相关录像无法关联")
                except Exception:
                    warnings.append(f"聚水潭已确认入库，本地记录待核对（编号 {receipt_id}），请勿重复提交")

                stats = None
                try:
                    stats = STORE.today_stats()
                except Exception:
                    warnings.append("暂时无法读取本地收货统计")

                self._ok(result=res, receipt_id=receipt_id, stats=stats, warning="；".join(warnings))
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
                rel_path, full = _create_media_file(tracking_no, ext)
                try:
                    vid = STORE.create_video(tracking_no, owner_co_id, owner_name, order_soid, rel_path, mime_type)
                except Exception:
                    full.unlink(missing_ok=True)
                    raise
                self._ok(id=vid, rel_path=rel_path, disk_free_gb=_disk_free_gb(VIDEO_DIR))
                return

            if path == "/api/video/finish":
                vid = int(body.get("id") or 0)
                expected_size = body.get("expected_size_bytes")
                duration = float(body.get("duration_sec") or 0)
                if type(expected_size) is not int or expected_size < 0 or not math.isfinite(duration) or duration < 0:
                    self._err("录像结束参数无效", 400)
                    return
                convert = False
                with VIDEO_WRITE_LOCK:
                    clip = STORE.get_video(vid)
                    if not clip:
                        self._err("录像记录不存在", 404)
                        return
                    full = _media_path(clip["rel_path"])
                    status = clip["status"]
                    size = full.stat().st_size if full.is_file() else 0
                    recorded_size = clip["recorded_size_bytes"]
                    if status == "recording":
                        complete = size > 0 and size == expected_size == clip["size_bytes"] and not body.get("interrupted")
                        status = "saved" if complete else "interrupted"
                        recorded_size = size
                        STORE.update_video(
                            vid, size_bytes=size, duration_sec=duration, status=status,
                            sku_summary=body.get("sku_summary"), recorded_size_bytes=recorded_size,
                        )
                        convert = complete and full.suffix.lower() == ".webm"
                    elif status == "saved" and (
                        not size or size != clip["size_bytes"] or recorded_size != expected_size
                    ):
                        self._err("录像已结束，录像文件大小无法确认", 409)
                        return
                # 仅对完整落盘的录像转码，原件保留至新路径写入数据库。
                if convert and runtime_env.find_ffmpeg():
                    threading.Thread(target=_transcode_video, args=(vid, full, clip["rel_path"]), daemon=True).start()
                self._ok(
                    id=vid, status=status, size_bytes=size, recorded_size_bytes=recorded_size,
                    rel_path=clip["rel_path"], receipt_id=clip["receipt_id"],
                )
                return

            if path == "/api/photo/save":
                data_url = body.get("image_data") or ""
                if "," in data_url:
                    data_url = data_url.split(",", 1)[1]
                try:
                    raw = base64.b64decode(data_url, validate=True)
                except ValueError:
                    raw = b""
                if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
                    self._err("无效的拍照数据", 400)
                    return
                tracking_no = (body.get("tracking_no") or "").strip()
                owner_name = (body.get("owner_name") or "").strip()
                video_id = int(body["video_id"]) if body.get("video_id") else None
                owner_co_id = body.get("owner_co_id")
                with VIDEO_WRITE_LOCK:
                    clip = STORE.get_video(video_id) if video_id else None
                    if (
                        not clip
                        or clip["tracking_no"] != tracking_no
                        or clip["owner_name"] != owner_name
                        or (owner_co_id is not None and clip["owner_co_id"] != owner_co_id)
                    ):
                        video_id = None
                    rel_path, full = _create_media_file(tracking_no, ".png", raw)
                    try:
                        pid = STORE.add_photo(tracking_no, owner_name, rel_path, len(raw), video_id)
                    except Exception:
                        full.unlink(missing_ok=True)
                        raise
                self._ok(id=pid, rel_path=rel_path, size_bytes=len(raw), video_id=video_id)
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
            try:
                vid = int(q.get("id") or 0)
                with VIDEO_WRITE_LOCK:
                    clip = STORE.get_video(vid)
                    if clip:
                        _media_path(clip["rel_path"]).unlink(missing_ok=True)
                        STORE.delete_video(vid)
            except (OSError, ValueError) as error:
                self._err(f"录像删除失败：{error}", 500)
                return
            self._ok(id=vid)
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
