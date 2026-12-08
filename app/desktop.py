# -*- coding: utf-8 -*-
"""
聚水潭售后收货助手 —— 独立原生桌面程序入口（WebView2 封装，不依赖外部浏览器）。
支持：
  - 单实例防多开互斥锁
  - 自动复用系统 WebView2 或离线固定版 WebView2 运行时
  - 本地 HTTP 业务服务随窗口生命周期自动启停
  - 摄像头录像权限在本地 WebView2 窗口中原生支持
"""
import argparse
import ctypes
import os
import sys
import threading
import time
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import runtime_env  # noqa: E402
import server as srv  # noqa: E402


def _acquire_single_instance():
    """Windows 单实例互斥锁，防止同时启动两个收货助手窗口。"""
    if os.name != "nt":
        return None
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    mutex = kernel32.CreateMutexW(None, False, "Local\\AfterSaleAssistantSingleInstance")
    err = ctypes.get_last_error()
    if err == 183:  # ERROR_ALREADY_EXISTS
        try:
            user32 = ctypes.WinDLL("user32")
            hwnd = user32.FindWindowW(None, "聚水潭售后收货助手")
            if hwnd:
                user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
        return False
    return mutex


def _show_error_box(title: str, text: str):
    if os.name == "nt":
        try:
            ctypes.WinDLL("user32").MessageBoxW(None, text, title, 0x10)
            return
        except Exception:
            pass
    sys.stderr.write(f"[{title}] {text}\n")


def _install_webview2_camera_permission_hook():
    """在 pywebview EdgeChromium 上自动授予本地 127.0.0.1 摄像头/麦克风权限，避免弹窗阻断录像。"""
    try:
        from webview.platforms import edgechromium as ec
        from Microsoft.Web.WebView2.Core import (
            CoreWebView2PermissionKind,
            CoreWebView2PermissionState,
        )

        orig_ready = ec.EdgeChrome.on_webview_ready

        def _patched_ready(self, sender, args):
            orig_ready(self, sender, args)
            try:
                core = self.webview.CoreWebView2
                if core is not None:
                    def _on_perm(_, pargs):
                        try:
                            uri = str(pargs.Uri or "")
                            kind = pargs.PermissionKind
                            if uri.startswith("http://127.0.0.1") and kind in (
                                CoreWebView2PermissionKind.Camera,
                                CoreWebView2PermissionKind.Microphone,
                                CoreWebView2PermissionKind.ClipboardRead,
                            ):
                                pargs.State = CoreWebView2PermissionState.Allow
                        except Exception:
                            pass

                    core.PermissionRequested += _on_perm
            except Exception:
                pass

        ec.EdgeChrome.on_webview_ready = _patched_ready
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser(description="聚水潭售后收货助手桌面端")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--server-only", action="store_true", help="仅启动本地 HTTP 服务，不打开桌面窗口")
    args = parser.parse_args()

    if args.server_only:
        port = srv.pick_port(args.port)
        httpd = ThreadingHTTPServer(("127.0.0.1", port), srv.Handler)
        print(f"[收货助手] 服务已启动：http://127.0.0.1:{port}/", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            httpd.server_close()
        return

    mutex = _acquire_single_instance()
    if mutex is False:
        return

    port = srv.pick_port(args.port)
    httpd = ThreadingHTTPServer(("127.0.0.1", port), srv.Handler)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()

    url = f"http://127.0.0.1:{port}/"
    storage_dir = os.path.join(runtime_env.data_root(), "webview2-profile")
    os.makedirs(storage_dir, exist_ok=True)

    try:
        import webview

        # 优先使用系统 WebView2，没有则自动回退离线固定版 WebView2
        if not runtime_env.detect_system_webview2_version():
            fixed = runtime_env.find_webview2_fixed_runtime()
            if fixed:
                webview.settings["WEBVIEW2_RUNTIME_PATH"] = fixed
            else:
                _show_error_box(
                    "缺少 WebView2 运行时",
                    "未检测到 Microsoft Edge WebView2 运行时。\n"
                    "请重新运行「聚水潭售后收货助手」安装程序并勾选安装 WebView2 组件。",
                )
                return

        _install_webview2_camera_permission_hook()

        window = webview.create_window(
            title="聚水潭售后收货助手",
            url=url,
            width=1380,
            height=880,
            min_size=(1024, 680),
            resizable=True,
            text_select=True,
        )
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=storage_dir,
            debug=False,
        )
    except Exception as e:
        _show_error_box("启动失败", f"桌面窗口启动失败：{e}")
    finally:
        try:
            httpd.shutdown()
            httpd.server_close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
