# -*- coding: utf-8 -*-
"""运行环境与组件自动探测（FFmpeg 录像组件 + WebView2 桌面运行时 + 目录管理）。
与参考项目 ReceivingAssistant 共享运行组件目录兼容：如果本机已安装过组件，直接复用。
"""
import os
import shutil
import subprocess
import sys

APP_VERSION = "1.0.0"


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def app_dir() -> str:
    """程序安装/源码根目录。"""
    if is_frozen():
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def bundle_dir() -> str:
    """只读资源目录（PyInstaller 打包后为 _MEIPASS，源码运行时为项目根）。"""
    if is_frozen():
        return getattr(sys, "_MEIPASS", app_dir())
    return app_dir()


def data_root() -> str:
    """可写数据目录：安装版放 %LOCALAPPDATA%\\AfterSaleAssistant，便携/源码版放项目目录。"""
    override = os.environ.get("AFTERSALE_DATA_DIR", "").strip()
    if override:
        return override
    base = app_dir()
    # 若安装在 Programs 或 Program Files 下，数据放 LocalAppData，升级不丢失且不需管理员权限
    low = base.lower()
    if is_frozen() and ("\\programs\\" in low or "\\program files" in low):
        local = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return os.path.join(local, "AfterSaleAssistant")
    return base


def find_ffmpeg() -> str:
    """按优先级探测本机已有的 ffmpeg.exe。"""
    local = os.environ.get("LOCALAPPDATA") or ""
    candidates = [
        os.path.join(app_dir(), "runtime", "ffmpeg", "ffmpeg.exe"),
        os.path.join(app_dir(), "tools", "ffmpeg.exe"),
        os.path.join(local, "AfterSaleAssistant", "runtime", "ffmpeg", "ffmpeg.exe") if local else "",
        os.path.join(local, "ReceivingAssistant", "runtime", "ffmpeg", "ffmpeg.exe") if local else "",
        os.path.join(local, "Programs", "ReceivingAssistant", "runtime", "ffmpeg", "ffmpeg.exe") if local else "",
        shutil.which("ffmpeg") or "",
    ]
    for p in candidates:
        if p and os.path.isfile(p):
            return os.path.abspath(p)
    return ""


def find_webview2_fixed_runtime() -> str:
    """若存在固定版本 WebView2 运行时目录，返回其路径。"""
    local = os.environ.get("LOCALAPPDATA") or ""
    candidates = [
        os.path.join(app_dir(), "runtime", "webview2"),
        os.path.join(local, "AfterSaleAssistant", "runtime", "webview2") if local else "",
        os.path.join(local, "ReceivingAssistant", "runtime", "webview2") if local else "",
        os.path.join(local, "Programs", "ReceivingAssistant", "runtime", "webview2") if local else "",
    ]
    for d in candidates:
        if d and os.path.isfile(os.path.join(d, "msedgewebview2.exe")):
            return os.path.abspath(d)
    return ""


def detect_system_webview2_version() -> str:
    """从 Windows 注册表探测 Evergreen WebView2 Runtime 版本。"""
    if os.name != "nt":
        return ""
    import winreg

    keys = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
        (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
    ]
    for root, sub in keys:
        try:
            with winreg.OpenKey(root, sub) as k:
                val, _ = winreg.QueryValueEx(k, "pv")
                if val and str(val).strip() not in ("", "0.0.0.0"):
                    return str(val).strip()
        except OSError:
            continue
    return ""


def env_status() -> dict:
    ff = find_ffmpeg()
    wv_sys = detect_system_webview2_version()
    wv_fix = find_webview2_fixed_runtime()
    return {
        "version": APP_VERSION,
        "frozen": is_frozen(),
        "app_dir": app_dir(),
        "data_root": data_root(),
        "ffmpeg_available": bool(ff),
        "ffmpeg_path": ff,
        "webview2_available": bool(wv_sys or wv_fix),
        "webview2_version": wv_sys or ("固定运行时" if wv_fix else ""),
        "webview2_fixed_dir": wv_fix,
    }


def transcode_webm_to_mp4(src_path: str) -> str | None:
    """若本机有 FFmpeg，将录制的 .webm 转为通用 H.264 .mp4（+faststart），成功返回新路径。"""
    ff = find_ffmpeg()
    if not ff or not os.path.isfile(src_path) or not src_path.lower().endswith(".webm"):
        return None
    if os.path.getsize(src_path) < 1024:
        return None
    dst_path = src_path[:-5] + ".mp4"
    tmp_path = src_path[:-5] + ".tmp.mp4"
    cmd = [
        ff, "-y", "-hide_banner", "-loglevel", "error",
        "-i", src_path,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an",
        tmp_path,
    ]
    creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    try:
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=180, creationflags=creationflags)
        if r.returncode == 0 and os.path.isfile(tmp_path) and os.path.getsize(tmp_path) > 1024:
            os.replace(tmp_path, dst_path)
            try:
                os.remove(src_path)
            except OSError:
                pass
            return dst_path
    except Exception:
        pass
    try:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
    except OSError:
        pass
    return None
