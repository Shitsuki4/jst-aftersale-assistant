import csv
import io
import json
import os
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from app import server


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db_path = os.path.join(directory.name, "receiving.db")
        self.store = server.Store(self.db_path)
        self.addCleanup(self.store.db.close)
        self.result = {"success": True, "asIds": [412], "ioIds": [816], "noInfoAsId": 412, "message": "入库成功"}
        self.client = Mock(uname="操作员", uid="7")
        self.client.save_goods.return_value = self.result
        patch_server = patch.multiple(server, STORE=self.store, CLIENT=self.client)
        patch_server.start()
        self.addCleanup(patch_server.stop)
        http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(http.server_close)
        thread = threading.Thread(target=http.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.base = f"http://127.0.0.1:{http.server_port}"
        self.today = time.strftime("%Y-%m-%d")

    def request(self, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = Request(self.base + path, data=data, headers={"Content-Type": "application/json"})
        return urlopen(request, timeout=5)

    def save(self, **fields):
        body = {"owner_co_id": 7, "tracking_no": "PKG-1", "items": [{"skuId": "SKU", "goodQty": 2}]}
        body.update(fields)
        with self.request("/api/scan/save", body) as response:
            return json.load(response)

    def pending(self):
        return [dict(row) for row in self.store.db.execute("SELECT * FROM receipt_record WHERE status='pending'")]

    def test_upstream_success_confirms_pending_and_links_matching_video(self):
        clip = self.store.create_video("PKG-1", 7, "", "", "clip.webm", "video/webm")

        def upstream(**_):
            self.assertEqual(self.pending()[0]["tracking_no"], "PKG-1")
            self.assertEqual(self.store.list_receipts(), [])
            self.assertIsNone(self.store.get_video(clip)["receipt_id"])
            return self.result

        self.client.save_goods.side_effect = upstream
        response = self.save(video_id=clip)
        self.assertTrue(response["ok"])
        self.assertEqual(response["warning"], "")
        self.assertEqual(response["stats"]["good"], 2)
        receipt = self.store.list_receipts()[0]
        self.assertEqual(receipt["as_ids"], [412])
        self.assertEqual(receipt["io_ids"], [816])
        self.assertEqual(receipt["no_info_as_id"], 412)
        self.assertEqual(receipt["video_id"], clip)
        self.assertEqual(self.store.get_video(clip)["receipt_id"], response["receipt_id"])
        self.assertEqual(self.pending(), [])

    def test_final_write_failure_returns_confirmed_result_and_preserves_pending(self):
        clip = self.store.create_video("PKG-1", 7, "", "", "clip.webm", "video/webm")
        self.store.db.executescript(
            """
            CREATE TRIGGER fail_link BEFORE UPDATE OF receipt_id ON video_clip
            BEGIN SELECT RAISE(ABORT, 'simulated local failure'); END;
            """
        )
        response = self.save(video_id=clip)
        self.assertTrue(response["ok"])
        self.assertEqual(response["result"], self.result)
        self.assertIn(str(response["receipt_id"]), response["warning"])
        self.assertEqual(self.pending()[0]["id"], response["receipt_id"])
        self.assertEqual(self.store.list_receipts(), [])
        self.assertEqual(response["stats"]["cnt"], 0)
        self.client.save_goods.assert_called_once()

    def test_statistics_failure_keeps_receipt_successful(self):
        with patch.object(self.store, "today_stats", side_effect=OSError("unavailable")):
            response = self.save()
        self.assertTrue(response["ok"])
        self.assertIsNone(response["stats"])
        self.assertIn("统计", response["warning"])
        self.assertEqual(self.store.list_receipts()[0]["id"], response["receipt_id"])

    def test_staging_failure_prevents_upstream_submission(self):
        with patch.object(self.store, "add_receipt", side_effect=OSError("unavailable")):
            response = self.save()
        self.assertFalse(response["ok"])
        self.client.save_goods.assert_not_called()

    def test_upstream_rejection_does_not_enter_confirmed_history(self):
        self.client.save_goods.side_effect = server.ApiError("拒绝入库")
        response = self.save()
        self.assertFalse(response["ok"])
        self.assertEqual(response["msg"], "拒绝入库")
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.store.list_receipts(), [])
        self.assertEqual(self.store.today_stats()["cnt"], 0)
        self.client.save_goods.assert_called_once()

    def test_expired_session_discards_pending(self):
        self.client.save_goods.side_effect = server.SessionExpired("会话已失效")
        response = self.save()
        self.assertFalse(response["ok"])
        self.assertTrue(response["session_expired"])
        self.assertEqual(self.pending(), [])

    def test_upstream_outcome_unknown_keeps_reference_and_prompts_verification(self):
        client = server.JstAfterSaleClient()
        client.uid = client.coid = "7"
        with (
            patch.object(server, "CLIENT", client),
            patch.object(client, "check_exist_skus"),
            patch("urllib.request.urlopen", side_effect=TimeoutError("simulated timeout")) as upstream,
        ):
            response = self.save()
        self.assertFalse(response["ok"])
        self.assertTrue(response["outcome_unknown"])
        self.assertIn("请先到聚水潭核对", response["msg"])
        self.assertEqual(self.pending()[0]["id"], response["receipt_id"])
        self.assertEqual(self.store.list_receipts(), [])
        upstream.assert_called_once()

    def test_unrelated_or_already_linked_video_does_not_block_receipt(self):
        for tracking, owner, status, existing in [
            ("PKG-OTHER", 7, "recording", None),
            ("PKG-1", 8, "recording", None),
            ("PKG-1", 7, "interrupted", None),
            ("PKG-1", 7, "saved", 99),
        ]:
            with self.subTest(tracking=tracking, owner=owner, status=status, existing=existing):
                clip = self.store.create_video(tracking, owner, "", "", "clip.webm", "video/webm")
                self.store.update_video(clip, status=status, receipt_id=existing)
                response = self.save(video_id=clip)
                self.assertTrue(response["ok"])
                self.assertIn("录像", response["warning"])
                self.assertIsNone(self.store.list_receipts()[0]["video_id"])
                self.assertEqual(self.store.get_video(clip)["receipt_id"], existing)

    def test_export_includes_every_matching_receipt_and_preserves_item_rows(self):
        receipt = {"tracking_no": "MATCH", "created_at": f"{self.today} 12:00:00"}
        for _ in range(1001):
            self.store.add_receipt(receipt)
        self.store.add_receipt({
            **receipt,
            "items": [{"skuId": "SKU-1", "goodQty": 3}, {"skuId": "SKU-2", "defectiveQty": 1}],
        })
        self.store.add_receipt(receipt, pending=True)
        self.store.add_receipt({**receipt, "tracking_no": "OTHER"})
        self.store.add_receipt({**receipt, "created_at": "2000-01-01 12:00:00"})

        query = urlencode({"keyword": "MATCH", "from": self.today, "to": self.today})
        with self.request(f"/api/receipts/export?{query}") as response:
            content = response.read()
            self.assertEqual(int(response.headers["Content-Length"]), len(content))
            self.assertEqual(response.headers.get_content_type(), "text/csv")
        self.assertTrue(content.startswith(b"\xef\xbb\xbf"))
        rows = list(csv.DictReader(io.StringIO(content.decode("utf-8-sig"), newline="")))
        self.assertEqual(len(rows), 1003)
        self.assertTrue(all(row["快递单号"] == "MATCH" for row in rows))
        self.assertEqual([(row["SKU编码"], row["入库总数"]) for row in rows[:2]], [("SKU-1", "3"), ("SKU-2", "1")])

    def test_empty_parcel_registration_keeps_evidence_and_skips_upstream_and_stats(self):
        clip = self.store.create_video("EMPTY-1", 7, "店铺", "WEB-1", "evidence.webm", "video/webm")
        self.store.update_video(clip, status="saved", size_bytes=800)
        photo = self.store.add_photo("EMPTY-1", "店铺", "evidence.png", 200, clip)
        payload = {
            "tracking_no": "EMPTY-1",
            "owner_co_id": 7,
            "owner_name": "店铺",
            "is_info_order": True,
            "order_meta": {"oId": 42, "soId": "WEB-1"},
            "remark": "开箱为空",
            "video_id": clip,
            "photo_ids": [photo],
            "items": [{"skuId": "DO-NOT-RECEIVE", "goodQty": 10}],
        }
        for existing in (False, True):
            with self.request("/api/empty-parcels", payload) as response:
                result = json.load(response)
            self.assertTrue(result["ok"])
            self.assertEqual(result["existing"], existing)
            self.assertEqual(result["warning"], "")
        self.client.save_goods.assert_not_called()
        self.assertEqual(self.store.today_stats()["cnt"], 0)
        self.assertEqual(self.store.list_receipts(), [])
        with self.request("/api/receipts?record_type=all") as response:
            rows = json.load(response)["rows"]
        self.assertEqual(len(rows), 1)
        receipt = rows[0]
        self.assertEqual(receipt["id"], result["receipt_id"])
        self.assertTrue(receipt["is_empty_parcel"])
        self.assertEqual(receipt["remark"], "开箱为空")
        self.assertEqual(receipt["order_soid"], "WEB-1")
        self.assertEqual(receipt["video_id"], clip)
        self.assertEqual(receipt["photo_ids"], [photo])
        self.assertEqual(receipt["items"], [])
        self.assertEqual(receipt["total_good"], 0)

    def test_empty_parcel_can_register_unknown_owner_and_rejects_unrelated_evidence(self):
        clip = self.store.create_video("EMPTY-2", 7, "店铺", "", "wrong.webm", "video/webm")
        photo = self.store.add_photo("EMPTY-2", "另一店铺", "wrong.png", 200)
        with self.request("/api/empty-parcels", {
            "tracking_no": "EMPTY-2", "owner_co_id": 2147483647, "owner_name": "所有商家",
            "video_id": clip, "photo_ids": [photo],
        }) as response:
            result = json.load(response)
        self.assertTrue(result["ok"])
        self.assertIn("举证", result["warning"])
        self.assertIsNone(self.store.get_video(clip)["receipt_id"])
        rows = self.store.list_receipts(record_type="empty_parcel")
        self.assertEqual(rows[0]["owner_name"], "货主待确认")
        self.assertIsNone(rows[0]["video_id"])
        self.assertEqual(rows[0]["photo_ids"], [])
        self.store.add_receipt({"tracking_no": "ARRIVED-1", "created_at": f"{self.today} 12:00:00"})
        with self.request("/api/receipts/export?record_type=empty_parcel") as response:
            records = list(csv.DictReader(io.StringIO(response.read().decode("utf-8-sig"))))
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["快递单号"], "EMPTY-2")
        self.assertEqual(records[0]["单据类型"], "空包（仅登记）")
        self.assertEqual(records[0]["入库总数"], "0")

    def test_legacy_receipts_remain_confirmed_after_schema_migration(self):
        receipt_id = self.store.add_receipt({"tracking_no": "LEGACY", "created_at": f"{self.today} 12:00:00"})
        self.store.db.execute("ALTER TABLE receipt_record DROP COLUMN status")
        migrated = server.Store(self.db_path)
        self.addCleanup(migrated.db.close)
        self.assertEqual(migrated.list_receipts()[0]["id"], receipt_id)
        self.assertEqual(migrated.today_stats()["cnt"], 1)


if __name__ == "__main__":
    unittest.main()
