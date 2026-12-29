"""
Viral Studio Hub — Fenêtre d'application native Windows (pywebview / WebView2).
- Démarre le serveur local Node.js en arrière-plan (port 3456) si besoin
- Définit un AppUserModelID dédié (HugoBirard.ViralStudioHub) + icône HD native + barre de titre sombre
- S'affiche dans le dock (Seelen UI / barre des tâches) avec son propre logo Viral Studio Hub (pas Edge !)
"""

from __future__ import annotations

import ctypes
import os
import shutil
import socket
import subprocess
import time
import webbrowser
from pathlib import Path

PORT = 3456
URL = f"http://localhost:{PORT}"
APP_UMID = "HugoBirard.ViralStudioHub"
APP_TITLE = "Viral Studio Hub"


def is_server_listening() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=0.25):
            return True
    except OSError:
        return False


def find_node() -> str:
    for c in (r"C:\Program Files\nodejs\node.exe", r"C:\Program Files (x86)\nodejs\node.exe"):
        if os.path.isfile(c):
            return c
    return shutil.which("node") or "node"


def ensure_server(app_dir: Path, server_js: Path) -> None:
    if is_server_listening():
        return
    node_exe = find_node()
    flags = 0
    if os.name == "nt":
        flags = subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(
        [node_exe, str(server_js)],
        cwd=str(app_dir),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )
    for _ in range(40):
        time.sleep(0.15)
        if is_server_listening():
            break


def apply_windows_branding(window, ico_path: Path) -> None:
    """Apply dark titlebar + HD icon (WinForms + Win32 WM_SETICON) to the native window."""
    if os.name != "nt":
        return
    try:
        # 1. Set WinForms Form.Icon directly if available
        if ico_path.is_file():
            try:
                import System.Drawing  # type: ignore

                native = getattr(window, "native", None)
                if native is not None:
                    native.Icon = System.Drawing.Icon(str(ico_path))
            except Exception:
                pass

        # 2. Locate HWND and apply WM_SETICON (BIG + SMALL) + Dark Titlebar (DWMWA 20)
        user32 = ctypes.windll.user32
        dwmapi = ctypes.windll.dwmapi
        hwnd = 0
        native = getattr(window, "native", None)
        if native is not None and hasattr(native, "Handle"):
            try:
                hwnd = int(native.Handle.ToInt64())
            except Exception:
                hwnd = 0
        if not hwnd:
            for _ in range(20):
                hwnd = user32.FindWindowW(None, APP_TITLE)
                if hwnd:
                    break
                time.sleep(0.1)

        if hwnd:
            # Dark mode titlebar (Windows 10 2004+ / Windows 11)
            val = ctypes.c_int(1)
            dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(val), ctypes.sizeof(val))

            if ico_path.is_file():
                IMAGE_ICON = 1
                LR_LOADFROMFILE = 0x0010
                WM_SETICON = 0x0080
                h_big = user32.LoadImageW(0, str(ico_path), IMAGE_ICON, 256, 256, LR_LOADFROMFILE)
                h_small = user32.LoadImageW(0, str(ico_path), IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
                if h_big:
                    user32.SendMessageW(hwnd, WM_SETICON, 1, h_big)
                if h_small:
                    user32.SendMessageW(hwnd, WM_SETICON, 0, h_small)
    except Exception:
        pass


def open_fallback_browser() -> None:
    for c in (
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ):
        if os.path.isfile(c):
            flags = subprocess.DETACHED_PROCESS if os.name == "nt" else 0
            subprocess.Popen(
                [c, f"--app={URL}", "--window-size=1420,900"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=flags,
                close_fds=True,
            )
            return
    webbrowser.open(URL)


def main() -> None:
    script_dir = Path(__file__).resolve().parent
    app_dir = script_dir.parent
    server_js = script_dir / "server.mjs"
    ico_path = script_dir / "viral-studio.ico"

    if not server_js.is_file():
        return

    if os.name == "nt":
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_UMID)
        except Exception:
            pass

    ensure_server(app_dir, server_js)

    try:
        import webview  # type: ignore

        win = webview.create_window(
            APP_TITLE,
            URL,
            width=1420,
            height=900,
            min_size=(960, 640),
            background_color="#0e0e11",
        )
        win.events.shown += lambda: apply_windows_branding(win, ico_path)
        webview.start(gui="edgechromium", private_mode=False)
    except Exception:
        open_fallback_browser()


if __name__ == "__main__":
    main()
