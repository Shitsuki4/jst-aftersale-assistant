# -*- coding: utf-8 -*-
"""Windows DPAPI 当前用户会话加密存储（参考 jst-batch-inbound/login_memory.py）。
绝不保存明文密码；仅加密保存登录后 Cookie，最长 30 天，退出即删。
"""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import tempfile
import time


def _dpapi(data: bytes, decrypt: bool = False) -> bytes:
    if os.name != "nt":
        raise OSError("保持登录仅支持 Windows 当前用户 DPAPI 加密存储")

    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]

    buf = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)))
    target = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    fn = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    fn.argtypes = [
        ctypes.POINTER(Blob),
        ctypes.c_void_p,
        ctypes.POINTER(Blob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(Blob),
    ]
    fn.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    if not fn(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(target.data, target.size)
    finally:
        kernel.LocalFree(target.data)


class LoginMemory:
    TTL = 30 * 86400

    def __init__(self, data_dir: str, store):
        self.path = Path(data_dir) / "login-session.dpapi"
        self.store = store

    def preferences(self) -> dict:
        return {
            "remember_account": self.store.get_kv("login_remember", "1") == "1",
            "keep_signed_in": self.store.get_kv("login_keep", "0") == "1",
        }

    def forget(self):
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass

    def completed(self, client, options: dict, account: str = "", kind: str = "pw") -> str:
        prefs = self.preferences()
        prefs = {k: bool(options.get(k, prefs[k])) for k in prefs}
        self.forget()
        self.store.set_kv("login_remember", "1" if prefs["remember_account"] else "0")
        self.store.set_kv("login_keep", "1" if prefs["keep_signed_in"] else "0")

        if account:
            if prefs["remember_account"]:
                self.store.save_account(account, kind)
            else:
                self.store.delete_account(account)

        if not prefs["keep_signed_in"]:
            return ""

        try:
            now = time.time()
            raw = json.dumps(
                {
                    "version": 1,
                    "created": now,
                    "expires": now + self.TTL,
                    "cookies": dict(client.cookies),
                },
                ensure_ascii=False,
            ).encode("utf-8")
            encrypted = _dpapi(raw, decrypt=False)
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix=".login-", dir=str(self.path.parent))
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(encrypted)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp_name, self.path)
            finally:
                Path(tmp_name).unlink(missing_ok=True)
            return ""
        except Exception:
            self.store.set_kv("login_keep", "0")
            return "登录成功，但本机加密保存登录状态失败；关闭软件后需重新登录。"

    def read(self):
        if not self.preferences()["keep_signed_in"]:
            self.forget()
            return None
        if not self.path.exists():
            return None
        try:
            if self.path.stat().st_size > 1024 * 1024:
                raise ValueError("oversize")
            payload = json.loads(_dpapi(self.path.read_bytes(), decrypt=True).decode("utf-8"))
            now = time.time()
            if (
                payload.get("version") != 1
                or not (0 <= now - payload["created"] <= self.TTL)
                or not (now < payload["expires"] <= payload["created"] + self.TTL)
            ):
                raise ValueError("expired")
            cookies = payload.get("cookies")
            if (
                not isinstance(cookies, dict)
                or not cookies.get("u_id")
                or not cookies.get("u_co_id")
            ):
                raise ValueError("invalid")
            return {str(k): str(v) for k, v in cookies.items()}
        except Exception:
            self.forget()
            return None
