# -*- coding: utf-8 -*-
"""本地 SQLite 持久化层：收货记录、商品明细、录像索引、拍照存证、配置与登录记忆。"""
import json
import os
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import closing


DEFAULT_VIDEO_SETTINGS = {
    "auto_record": True,
    "auto_stop_on_save": True,
    "show_preview": True,
    "camera_id": "",
    "resolution": "1280x720",
    "fps": 24,
    "rotation": 0,
    "mirror": False,
    "overlay_time": True,
    "overlay_tracking": True,
    "overlay_owner": True,
    "overlay_order": True,
    "overlay_sku": True,
    "sound_enabled": True,
    "sound_volume": 70,
    "disk_warn_gb": 10,
}


class Store:
    def __init__(self, db_path: str):
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self._db_path = db_path
        self._lock = threading.Lock()
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self._init_schema()

    def _init_schema(self):
        with self._lock:
            self.db.executescript(
                """
                CREATE TABLE IF NOT EXISTS kv (
                    k TEXT PRIMARY KEY,
                    v TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS remembered_account (
                    account TEXT PRIMARY KEY,
                    kind TEXT NOT NULL DEFAULT 'pw',
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS receipt_record (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    operator TEXT NOT NULL DEFAULT '',
                    owner_co_id INTEGER NOT NULL,
                    owner_name TEXT NOT NULL DEFAULT '',
                    tracking_no TEXT NOT NULL,
                    is_info_order INTEGER NOT NULL DEFAULT 0,
                    order_oid INTEGER NOT NULL DEFAULT 0,
                    order_soid TEXT NOT NULL DEFAULT '',
                    order_type TEXT NOT NULL DEFAULT '',
                    lc_name TEXT NOT NULL DEFAULT '',
                    question_type TEXT NOT NULL DEFAULT '',
                    remark TEXT NOT NULL DEFAULT '',
                    as_ids_json TEXT NOT NULL DEFAULT '[]',
                    io_ids_json TEXT NOT NULL DEFAULT '[]',
                    no_info_as_id INTEGER NOT NULL DEFAULT 0,
                    message TEXT NOT NULL DEFAULT '',
                    total_good INTEGER NOT NULL DEFAULT 0,
                    total_defective INTEGER NOT NULL DEFAULT 0,
                    video_id INTEGER,
                    items_json TEXT NOT NULL DEFAULT '[]',
                    status TEXT NOT NULL DEFAULT 'confirmed'
                );
                CREATE INDEX IF NOT EXISTS idx_receipt_tracking ON receipt_record(tracking_no);
                CREATE INDEX IF NOT EXISTS idx_receipt_created ON receipt_record(created_at);

                CREATE TABLE IF NOT EXISTS video_clip (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    finished_at TEXT NOT NULL DEFAULT '',
                    tracking_no TEXT NOT NULL DEFAULT '',
                    owner_co_id INTEGER NOT NULL DEFAULT 0,
                    owner_name TEXT NOT NULL DEFAULT '',
                    order_soid TEXT NOT NULL DEFAULT '',
                    sku_summary TEXT NOT NULL DEFAULT '',
                    rel_path TEXT NOT NULL,
                    mime_type TEXT NOT NULL DEFAULT 'video/webm',
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    recorded_size_bytes INTEGER,
                    duration_sec REAL NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'recording',
                    receipt_id INTEGER
                );
                CREATE INDEX IF NOT EXISTS idx_video_tracking ON video_clip(tracking_no);
                CREATE INDEX IF NOT EXISTS idx_video_created ON video_clip(created_at);

                CREATE TABLE IF NOT EXISTS photo_snap (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    tracking_no TEXT NOT NULL DEFAULT '',
                    owner_name TEXT NOT NULL DEFAULT '',
                    rel_path TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    video_id INTEGER
                );
                CREATE INDEX IF NOT EXISTS idx_photo_tracking ON photo_snap(tracking_no);

                CREATE TABLE IF NOT EXISTS empty_parcel_photo (
                    photo_id INTEGER PRIMARY KEY REFERENCES photo_snap(id) ON DELETE CASCADE,
                    receipt_id INTEGER NOT NULL REFERENCES receipt_record(id) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_empty_parcel_photo_receipt ON empty_parcel_photo(receipt_id);

                CREATE TABLE IF NOT EXISTS command_code (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    name TEXT NOT NULL DEFAULT '',
                    owner_co_id INTEGER NOT NULL DEFAULT 0,
                    owner_name TEXT NOT NULL DEFAULT '',
                    items_json TEXT NOT NULL DEFAULT '[]',
                    auto_save INTEGER NOT NULL DEFAULT 0,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    updated_at TEXT NOT NULL DEFAULT ''
                );
                """
            )
            with self.db:
                self.db.execute("BEGIN IMMEDIATE")
                receipt_columns = self.db.execute("PRAGMA table_info(receipt_record)").fetchall()
                if not any(row["name"] == "status" for row in receipt_columns):
                    self.db.execute("ALTER TABLE receipt_record ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'")
                video_columns = self.db.execute("PRAGMA table_info(video_clip)").fetchall()
                if not any(row["name"] == "recorded_size_bytes" for row in video_columns):
                    self.db.execute("ALTER TABLE video_clip ADD COLUMN recorded_size_bytes INTEGER")

    def get_kv(self, k: str, default: str = "") -> str:
        with self._lock:
            row = self.db.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
            return row["v"] if row else default

    def set_kv(self, k: str, v: str):
        with self._lock:
            self.db.execute("INSERT OR REPLACE INTO kv(k, v) VALUES(?, ?)", (k, str(v)))
            self.db.commit()

    def save_account(self, account: str, kind: str = "pw"):
        with self._lock:
            self.db.execute(
                "INSERT OR REPLACE INTO remembered_account(account, kind, updated_at) VALUES(?, ?, ?)",
                (account.strip(), kind, time.time()),
            )
            self.db.commit()

    def delete_account(self, account: str):
        with self._lock:
            self.db.execute("DELETE FROM remembered_account WHERE account=?", (account.strip(),))
            self.db.commit()

    def list_accounts(self) -> list[dict]:
        with self._lock:
            rows = self.db.execute(
                "SELECT account, kind, updated_at FROM remembered_account ORDER BY updated_at DESC LIMIT 10"
            ).fetchall()
            return [dict(r) for r in rows]

    def get_video_settings(self) -> dict:
        raw = self.get_kv("video_settings", "")
        cfg = dict(DEFAULT_VIDEO_SETTINGS)
        if raw:
            try:
                cfg.update(json.loads(raw))
            except Exception:
                pass
        return cfg

    def save_video_settings(self, patch: dict) -> dict:
        cfg = self.get_video_settings()
        for k in DEFAULT_VIDEO_SETTINGS:
            if k in patch:
                cfg[k] = patch[k]
        self.set_kv("video_settings", json.dumps(cfg, ensure_ascii=False))
        return cfg

    def add_receipt(self, rec: dict, *, pending: bool = False) -> int:
        with self._lock, self.db:
            cur = self.db.execute(
                """
                INSERT INTO receipt_record (
                    created_at, operator, owner_co_id, owner_name, tracking_no,
                    is_info_order, order_oid, order_soid, order_type, lc_name,
                    question_type, remark, as_ids_json, io_ids_json, no_info_as_id,
                    message, total_good, total_defective, video_id, items_json, status
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    rec["created_at"],
                    rec.get("operator", ""),
                    int(rec.get("owner_co_id") or 0),
                    rec.get("owner_name", ""),
                    rec["tracking_no"],
                    1 if rec.get("is_info_order") else 0,
                    int(rec.get("order_oid") or 0),
                    rec.get("order_soid") or "",
                    rec.get("order_type") or "",
                    rec.get("lc_name") or "",
                    rec.get("question_type") or "",
                    rec.get("remark") or "",
                    json.dumps(rec.get("as_ids") or [], ensure_ascii=False),
                    json.dumps(rec.get("io_ids") or [], ensure_ascii=False),
                    int(rec.get("no_info_as_id") or 0),
                    rec.get("message") or "",
                    int(rec.get("total_good") or 0),
                    int(rec.get("total_defective") or 0),
                    int(rec["video_id"]) if rec.get("video_id") else None,
                    json.dumps(rec.get("items") or [], ensure_ascii=False),
                    "pending" if pending else "confirmed",
                ),
            )
            rid = cur.lastrowid
            if not pending:
                self._link_receipt_video(rid)
            return rid

    def confirm_receipt(self, receipt_id: int, result: dict) -> bool:
        with self._lock, self.db:
            cur = self.db.execute(
                """
                UPDATE receipt_record
                SET status='confirmed', as_ids_json=?, io_ids_json=?, no_info_as_id=?, message=?
                WHERE id=? AND status='pending'
                """,
                (
                    json.dumps(result.get("asIds") or [], ensure_ascii=False),
                    json.dumps(result.get("ioIds") or [], ensure_ascii=False),
                    result.get("noInfoAsId") or 0,
                    result.get("message") or "",
                    receipt_id,
                ),
            )
            if cur.rowcount != 1:
                raise ValueError(f"待确认收货记录不存在（{receipt_id}）")
            return self._link_receipt_video(receipt_id)

    def discard_pending_receipt(self, receipt_id: int):
        with self._lock, self.db:
            self.db.execute("DELETE FROM receipt_record WHERE id=? AND status='pending'", (receipt_id,))

    def register_empty_parcel(self, record: dict, photo_ids: list[int]) -> tuple[int, bool, bool]:
        with self._lock, self.db:
            self.db.execute("BEGIN IMMEDIATE")
            existing = self.db.execute(
                """
                SELECT id, video_id FROM receipt_record
                WHERE status='empty_parcel' AND tracking_no=? AND owner_co_id=?
                """,
                (record["tracking_no"], record["owner_co_id"]),
            ).fetchone()
            if existing:
                receipt_id = existing["id"]
                linked_video = record["video_id"] in (None, existing["video_id"])
                if record["video_id"] and existing["video_id"] is None:
                    self.db.execute("UPDATE receipt_record SET video_id=? WHERE id=?", (record["video_id"], receipt_id))
                    linked_video = self._link_receipt_video(receipt_id, allow_interrupted=True)
            else:
                cur = self.db.execute(
                    """
                    INSERT INTO receipt_record (
                        created_at, operator, owner_co_id, owner_name, tracking_no, is_info_order,
                        order_oid, order_soid, order_type, lc_name, remark, video_id, status
                    ) VALUES (
                        :created_at, :operator, :owner_co_id, :owner_name, :tracking_no, :is_info_order,
                        :order_oid, :order_soid, :order_type, :lc_name, :remark, :video_id, 'empty_parcel'
                    )
                    """,
                    record,
                )
                receipt_id = cur.lastrowid
                linked_video = self._link_receipt_video(receipt_id, allow_interrupted=True)
            self.db.executemany(
                """
                INSERT OR IGNORE INTO empty_parcel_photo(photo_id, receipt_id)
                SELECT id, ? FROM photo_snap WHERE id=? AND tracking_no=? AND owner_name=?
                """,
                ((receipt_id, photo_id, record["tracking_no"], record["evidence_owner_name"]) for photo_id in photo_ids),
            )
            linked_photos = {row[0] for row in self.db.execute(
                "SELECT photo_id FROM empty_parcel_photo WHERE receipt_id=?", (receipt_id,)
            )}
            return receipt_id, bool(existing), linked_video and linked_photos.issuperset(photo_ids)

    def _link_receipt_video(self, receipt_id: int, *, allow_interrupted: bool = False) -> bool:
        receipt = self.db.execute(
            "SELECT video_id, tracking_no, owner_co_id FROM receipt_record WHERE id=?",
            (receipt_id,),
        ).fetchone()
        if receipt["video_id"] is None:
            return True
        linked = self.db.execute(
            """
            UPDATE video_clip SET receipt_id=?
            WHERE id=? AND tracking_no=? AND owner_co_id=?
              AND (status IN ('recording', 'saved') OR (? AND status='interrupted' AND size_bytes>0))
              AND (receipt_id IS NULL OR receipt_id=?)
            """,
            (receipt_id, receipt["video_id"], receipt["tracking_no"], receipt["owner_co_id"], allow_interrupted, receipt_id),
        ).rowcount
        if linked == 1:
            return True
        self.db.execute("UPDATE receipt_record SET video_id=NULL WHERE id=?", (receipt_id,))
        return False

    @staticmethod
    def _receipt_query(keyword: str, date_from: str, date_to: str, record_type: str) -> tuple[str, list]:
        where = [{
            "all": "status IN ('confirmed', 'empty_parcel')",
            "empty_parcel": "status='empty_parcel'",
        }.get(record_type, "status='confirmed'")]
        params = []
        if keyword:
            like = f"%{keyword.strip()}%"
            where.append(
                "(tracking_no LIKE ? OR owner_name LIKE ? OR order_soid LIKE ? OR items_json LIKE ? OR as_ids_json LIKE ? OR remark LIKE ?)"
            )
            params.extend([like] * 6)
        if date_from:
            where.append("created_at >= ?")
            params.append(date_from.strip() + " 00:00:00")
        if date_to:
            where.append("created_at <= ?")
            params.append(date_to.strip() + " 23:59:59")
        sql = """
            SELECT receipt_record.*,
                   (SELECT group_concat(photo_id) FROM empty_parcel_photo WHERE receipt_id=receipt_record.id) AS photo_ids
            FROM receipt_record WHERE
        """ + " AND ".join(where) + " ORDER BY id DESC"
        return sql, params

    @staticmethod
    def _receipt_row(row: sqlite3.Row) -> dict:
        receipt = dict(row)
        receipt["is_empty_parcel"] = receipt.pop("status") == "empty_parcel"
        receipt["photo_ids"] = [int(pid) for pid in (receipt.pop("photo_ids") or "").split(",") if pid]
        receipt["as_ids"] = json.loads(receipt.pop("as_ids_json") or "[]")
        receipt["io_ids"] = json.loads(receipt.pop("io_ids_json") or "[]")
        receipt["items"] = json.loads(receipt.pop("items_json") or "[]")
        receipt["is_info_order"] = bool(receipt["is_info_order"])
        return receipt

    def list_receipts(self, keyword: str = "", date_from: str = "", date_to: str = "", limit: int = 200,
                      record_type: str = "") -> list[dict]:
        sql, params = self._receipt_query(keyword, date_from, date_to, record_type)
        params.append(min(1000, max(1, int(limit))))
        with self._lock:
            rows = self.db.execute(sql + " LIMIT ?", params).fetchall()
        return [self._receipt_row(row) for row in rows]

    def iter_receipts(self, keyword: str = "", date_from: str = "", date_to: str = "", record_type: str = "") -> Iterator[dict]:
        sql, params = self._receipt_query(keyword, date_from, date_to, record_type)
        with closing(sqlite3.connect(self._db_path)) as db:
            db.row_factory = sqlite3.Row
            for row in db.execute(sql, params):
                yield self._receipt_row(row)

    def today_stats(self) -> dict:
        today = time.strftime("%Y-%m-%d")
        with self._lock:
            row = self.db.execute(
                """
                SELECT COUNT(*) AS cnt,
                       COALESCE(SUM(total_good), 0) AS good,
                       COALESCE(SUM(total_defective), 0) AS defective,
                       COALESCE(SUM(CASE WHEN is_info_order=1 THEN 1 ELSE 0 END), 0) AS matched_cnt,
                       COALESCE(SUM(CASE WHEN is_info_order=0 THEN 1 ELSE 0 END), 0) AS noinfo_cnt
                FROM receipt_record
                WHERE status='confirmed' AND created_at >= ?
                """,
                (today + " 00:00:00",),
            ).fetchone()
            return dict(row) if row else {"cnt": 0, "good": 0, "defective": 0, "matched_cnt": 0, "noinfo_cnt": 0}

    def create_video(self, tracking_no: str, owner_co_id: int, owner_name: str, order_soid: str, rel_path: str, mime_type: str) -> int:
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        with self._lock:
            cur = self.db.execute(
                """
                INSERT INTO video_clip (
                    created_at, tracking_no, owner_co_id, owner_name, order_soid, rel_path, mime_type, status
                ) VALUES (?,?,?,?,?,?,?,'recording')
                """,
                (now, tracking_no, int(owner_co_id or 0), owner_name or "", order_soid or "", rel_path, mime_type),
            )
            self.db.commit()
            return cur.lastrowid

    def update_video(self, video_id: int, size_bytes: int | None = None, duration_sec: float | None = None,
                     status: str | None = None, sku_summary: str | None = None, receipt_id: int | None = None,
                     rel_path: str | None = None, mime_type: str | None = None,
                     recorded_size_bytes: int | None = None):
        sets = []
        params = []
        if size_bytes is not None:
            sets.append("size_bytes=?")
            params.append(int(size_bytes))
        if recorded_size_bytes is not None:
            sets.append("recorded_size_bytes=?")
            params.append(int(recorded_size_bytes))
        if duration_sec is not None:
            sets.append("duration_sec=?")
            params.append(round(float(duration_sec), 1))
        if status is not None:
            sets.append("status=?")
            params.append(status)
            if status in ("saved", "interrupted"):
                sets.append("finished_at=?")
                params.append(time.strftime("%Y-%m-%d %H:%M:%S"))
        if sku_summary is not None:
            sets.append("sku_summary=?")
            params.append(sku_summary)
        if receipt_id is not None:
            sets.append("receipt_id=?")
            params.append(int(receipt_id))
        if rel_path is not None:
            sets.append("rel_path=?")
            params.append(rel_path)
        if mime_type is not None:
            sets.append("mime_type=?")
            params.append(mime_type)
        if not sets:
            return
        params.append(int(video_id))
        with self._lock:
            self.db.execute(f"UPDATE video_clip SET {', '.join(sets)} WHERE id=?", params)
            self.db.commit()

    def get_video(self, video_id: int):
        with self._lock:
            row = self.db.execute("SELECT * FROM video_clip WHERE id=?", (int(video_id),)).fetchone()
            return dict(row) if row else None

    def list_videos(self, keyword: str = "", limit: int = 200) -> list[dict]:
        where = []
        params = []
        if keyword:
            like = f"%{keyword.strip()}%"
            where.append("(tracking_no LIKE ? OR owner_name LIKE ? OR order_soid LIKE ? OR sku_summary LIKE ?)")
            params.extend([like, like, like, like])
        sql = "SELECT * FROM video_clip"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(min(500, max(1, int(limit))))
        with self._lock:
            rows = self.db.execute(sql, params).fetchall()
            return [dict(r) for r in rows]

    def delete_video(self, video_id: int):
        with self._lock:
            row = self.db.execute("SELECT * FROM video_clip WHERE id=?", (int(video_id),)).fetchone()
            if not row:
                return None
            self.db.execute("UPDATE receipt_record SET video_id=NULL WHERE video_id=?", (int(video_id),))
            self.db.execute("UPDATE photo_snap SET video_id=NULL WHERE video_id=?", (int(video_id),))
            self.db.execute("DELETE FROM video_clip WHERE id=?", (int(video_id),))
            self.db.commit()
            return dict(row)

    def add_photo(self, tracking_no: str, owner_name: str, rel_path: str, size_bytes: int, video_id: int | None = None) -> int:
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        with self._lock:
            cur = self.db.execute(
                "INSERT INTO photo_snap (created_at, tracking_no, owner_name, rel_path, size_bytes, video_id) VALUES (?,?,?,?,?,?)",
                (now, tracking_no, owner_name, rel_path, int(size_bytes), video_id),
            )
            self.db.commit()
            return cur.lastrowid

    def get_photo(self, photo_id: int):
        with self._lock:
            row = self.db.execute("SELECT * FROM photo_snap WHERE id=?", (photo_id,)).fetchone()
            return dict(row) if row else None

    def list_photos(self, tracking_no: str = "", limit: int = 100) -> list[dict]:
        with self._lock:
            if tracking_no:
                rows = self.db.execute(
                    "SELECT * FROM photo_snap WHERE tracking_no LIKE ? ORDER BY id DESC LIMIT ?",
                    (f"%{tracking_no.strip()}%", limit),
                ).fetchall()
            else:
                rows = self.db.execute(
                    "SELECT * FROM photo_snap ORDER BY id DESC LIMIT ?", (limit,)
                ).fetchall()
            return [dict(r) for r in rows]

    # ---------------- 指令码入库规则 ----------------
    def list_command_codes(self) -> list[dict]:
        with self._lock:
            rows = self.db.execute(
                "SELECT * FROM command_code ORDER BY enabled DESC, id DESC"
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["items"] = json.loads(d.pop("items_json", "[]") or "[]")
            d["auto_save"] = bool(d["auto_save"])
            d["enabled"] = bool(d["enabled"])
            out.append(d)
        return out

    def save_command_code(self, data: dict) -> int:
        code = (data.get("code") or "").strip()
        if not code:
            raise ValueError("指令条码不能为空（例如 RK-001）")
        raw_items = data.get("items") or []
        clean_items = []
        for it in raw_items:
            sku = str(it.get("skuId") or "").strip()
            g = max(0, int(it.get("goodQty") or 0))
            d = max(0, int(it.get("defectiveQty") or 0))
            if sku and (g + d) > 0:
                clean_items.append({
                    "skuId": sku,
                    "name": str(it.get("name") or "").strip(),
                    "propertiesValue": str(it.get("propertiesValue") or "").strip(),
                    "goodQty": g,
                    "defectiveQty": d,
                })
        if not clean_items:
            raise ValueError("请至少配置 1 条有效的 [编码 × 数量]")

        name = (data.get("name") or "").strip()
        owner_co_id = int(data.get("owner_co_id") or 0)
        owner_name = (data.get("owner_name") or "").strip()
        auto_save = 1 if data.get("auto_save") else 0
        enabled = 1 if data.get("enabled", True) else 0
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        cid = int(data.get("id") or 0)

        with self._lock:
            if cid > 0:
                self.db.execute(
                    """
                    UPDATE command_code
                    SET code=?, name=?, owner_co_id=?, owner_name=?, items_json=?, auto_save=?, enabled=?, updated_at=?
                    WHERE id=?
                    """,
                    (code, name, owner_co_id, owner_name, json.dumps(clean_items, ensure_ascii=False), auto_save, enabled, now, cid),
                )
                self.db.commit()
                return cid
            cur = self.db.execute(
                """
                INSERT INTO command_code (code, name, owner_co_id, owner_name, items_json, auto_save, enabled, updated_at)
                VALUES (?,?,?,?,?,?,?,?)
                """,
                (code, name, owner_co_id, owner_name, json.dumps(clean_items, ensure_ascii=False), auto_save, enabled, now),
            )
            self.db.commit()
            return cur.lastrowid

    def delete_command_code(self, cid: int):
        with self._lock:
            self.db.execute("DELETE FROM command_code WHERE id=?", (int(cid),))
            self.db.commit()
