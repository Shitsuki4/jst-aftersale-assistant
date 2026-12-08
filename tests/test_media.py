import base64
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app import server


class MediaTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.videos = root / "videos"
        self.store = server.Store(str(root / "receiving.db"))
        self.addCleanup(self.store.db.close)
        self.enterContext(patch.multiple(server, STORE=self.store, VIDEO_DIR=str(self.videos)))
        self.enterContext(patch.object(server.runtime_env, "find_ffmpeg", return_value=""))
        stamp = time.strptime("2026-01-01 12:00:00", "%Y-%m-%d %H:%M:%S")
        self.enterContext(patch.object(server.time, "localtime", return_value=stamp))
        http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(http.server_close)
        thread = threading.Thread(target=http.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.url = f"http://127.0.0.1:{http.server_port}"

    def request(self, path, body, method="POST"):
        headers = {"Content-Type": "application/octet-stream" if isinstance(body, bytes) else "application/json"}
        raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        request = Request(self.url + path, data=raw, headers=headers, method=method)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return json.load(response)

    def start(self):
        return self.request("/api/video/start", {"tracking_no": "PKG-1", "owner_co_id": 17, "owner_name": "商家"})

    def upload(self, clip, offset, chunk):
        return self.request(f"/api/video/chunk?id={clip['id']}&offset={offset}", chunk)

    def finish(self, clip, size, **extra):
        return self.request("/api/video/finish", {"id": clip["id"], "expected_size_bytes": size, **extra})

    def test_same_second_video_paths_are_independent(self):
        first = self.start()
        self.assertTrue(self.upload(first, 0, b"first")["ok"])
        second = self.start()
        self.assertTrue(self.upload(second, 0, b"second")["ok"])
        self.assertEqual(self.finish(first, 5)["status"], "saved")
        self.assertEqual(self.finish(second, 6)["status"], "saved")
        self.assertNotEqual(first["rel_path"], second["rel_path"])
        self.assertEqual((self.videos / first["rel_path"]).read_bytes(), b"first")
        self.assertEqual((self.videos / second["rel_path"]).read_bytes(), b"second")

    def test_incomplete_empty_and_interrupted_recordings_remain_available(self):
        incomplete = self.start()
        empty = self.start()
        interrupted = self.start()
        self.assertTrue(self.upload(incomplete, 0, b"prefix")["ok"])
        self.assertFalse(self.upload(incomplete, 0, b"overlap")["ok"])
        self.assertEqual(self.finish(incomplete, 9)["status"], "interrupted")
        self.assertFalse(self.upload(incomplete, 6, b"late")["ok"])
        self.assertEqual((self.videos / incomplete["rel_path"]).read_bytes(), b"prefix")
        self.assertEqual(self.finish(empty, 0)["status"], "interrupted")
        self.assertTrue(self.upload(interrupted, 0, b"data")["ok"])
        self.assertEqual(self.finish(interrupted, 4, interrupted=True)["status"], "interrupted")
        self.assertEqual(self.finish(interrupted, 4)["status"], "interrupted")

    def test_finish_is_idempotent_and_leaves_receipt_association_to_receipts(self):
        clip = self.start()
        self.assertTrue(self.upload(clip, 0, b"data")["ok"])
        first = self.finish(clip, 4, duration_sec=2, receipt_id=100)
        self.assertTrue(first["ok"])
        self.assertIsNone(first["receipt_id"])
        self.assertFalse(self.upload(clip, 4, b"late")["ok"])
        second = self.finish(clip, 4)
        self.assertEqual(second, first)
        self.assertEqual(self.store.get_video(clip["id"])["duration_sec"], 2)

    def test_photos_are_distinct_and_link_only_to_matching_video(self):
        clip = self.start()
        first_data = b"\x89PNG\r\n\x1a\nfirst"
        second_data = b"\x89PNG\r\n\x1a\nsecond"
        photo = {"tracking_no": "PKG-1", "owner_name": "商家", "video_id": clip["id"]}
        first = self.request("/api/photo/save", {**photo, "image_data": base64.b64encode(first_data).decode()})
        second = self.request("/api/photo/save", {**photo, "image_data": base64.b64encode(second_data).decode()})
        unrelated = self.request("/api/photo/save", {**photo, "tracking_no": "PKG-2", "image_data": base64.b64encode(second_data).decode()})
        self.assertNotEqual(first["rel_path"], second["rel_path"])
        self.assertEqual((self.videos / first["rel_path"]).read_bytes(), first_data)
        self.assertEqual((self.videos / second["rel_path"]).read_bytes(), second_data)
        self.assertEqual(self.store.get_photo(first["id"])["video_id"], clip["id"])
        self.assertIsNone(self.store.get_photo(unrelated["id"])["video_id"])
        deletion = self.request(f"/api/videos?id={clip['id']}", b"", method="DELETE")
        self.assertTrue(deletion["ok"])
        self.assertIsNone(self.store.get_photo(first["id"])["video_id"])
