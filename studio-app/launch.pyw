"""
Viral Studio Hub — Fenêtre d'application native Windows (pywebview / WebView2).
- Démarre le serveur local Node.js en arrière-plan (port 3456) si besoin
- Redirige stdout/stderr proprement sous pythonw.exe (zéro crash silencieux)
- Applique un AppUserModelID dédié (HugoBirard.ViralStudioHub) sur le processus ET la fenêtre
  ainsi que l'icône HD native + barre de titre sombre (100 % thread-safe Win32)
"""

from __future__ import annotations

import ctypes
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import webbrowser
from pathlib import Path

PORT = 3456
URL = f"http://localhost:{PORT}"
APP_UMID = "HugoBirard.ViralStudioHub"
APP_TITLE = "Viral Studio Hub"


def setup_logging(app_dir: Path) -> None:
    """Under pythonw.exe sys.stdout/stderr are None; redirect them safely to a log file."""
    log_dir = app_dir / "_audio_build"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "launcher.log"
    if sys.stdout is None or sys.stderr is None:
        fh = open(log_file, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = fh
        if sys.stderr is None:
            sys.stderr = fh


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


def apply_win32_window_branding(ico_path: Path) -> None:
    """Pure thread-safe Win32 branding: dark titlebar + HD icon + foreground focus."""
    if os.name != "nt":
        return
    user32 = ctypes.windll.user32
    dwmapi = ctypes.windll.dwmapi

    hwnd = 0
    for _ in range(50):
        hwnd = user32.FindWindowW(None, APP_TITLE)
        if hwnd:
            break
        time.sleep(0.1)
    if not hwnd:
        return

    try:
        # Dark titlebar (Windows 10/11)
        val = ctypes.c_int(1)
        dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(val), ctypes.sizeof(val))
    except Exception:
        pass

    try:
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

    try:
        SW_SHOW = 5
        user32.ShowWindow(hwnd, SW_SHOW)
        user32.SetForegroundWindow(hwnd)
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

    setup_logging(app_dir)

    if not server_js.is_file():
        return

    if os.name == "nt":
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_UMID)
        except Exception:
            pass

    ensure_server(app_dir, server_js)

    # If a Viral Studio Hub window is already open, just bring it to front!
    if os.name == "nt":
        try:
            existing = ctypes.windll.user32.FindWindowW(None, APP_TITLE)
            if existing:
                ctypes.windll.user32.ShowWindow(existing, 9)  # SW_RESTORE
                ctypes.windll.user32.SetForegroundWindow(existing)
                return
        except Exception:
            pass

    try:
        import webview  # type: ignore

        profile_dir = app_dir / "_webview_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)

        win = webview.create_window(
            APP_TITLE,
            URL,
            width=1420,
            height=900,
            min_size=(960, 640),
            background_color="#0e0e11",
        )
        threading.Thread(target=apply_win32_window_branding, args=(ico_path,), daemon=True).start()
        webview.start(gui="edgechromium", private_mode=False, storage_path=str(profile_dir))
    except Exception:
        traceback.print_exc()
        open_fallback_browser()


if __name__ == "__main__":
    main()
