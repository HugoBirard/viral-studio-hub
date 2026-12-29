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


def set_hwnd_aumid(hwnd: int, aumid: str) -> None:
    """Set System.AppUserModel.ID directly on the HWND's Win32 IPropertyStore so Seelen UI & Taskbar match our icon."""
    try:
        from ctypes import POINTER, Structure, byref, c_uint, c_ulong, c_ushort, c_void_p, c_wchar_p, cast, windll

        class GUID(Structure):
            _fields_ = [
                ("Data1", c_ulong),
                ("Data2", c_ushort),
                ("Data3", c_ushort),
                ("Data4", ctypes.c_ubyte * 8),
            ]

        class PROPERTYKEY(Structure):
            _fields_ = [("fmtid", GUID), ("pid", c_uint)]

        class PROPVARIANT(Structure):
            _fields_ = [
                ("vt", c_ushort),
                ("r1", c_ushort),
                ("r2", c_ushort),
                ("r3", c_ushort),
                ("val", c_wchar_p),
                ("pad", c_void_p),
            ]

        # IID_IPropertyStore = {886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}
        iid_ps = GUID(0x886D8EEB, 0x8CF2, 0x4446, (ctypes.c_ubyte * 8)(0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99))
        # PKEY_AppUserModel_ID = {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, pid 5
        pkey_aumid = PROPERTYKEY(
            GUID(0x9F4C2855, 0x9F79, 0x4B39, (ctypes.c_ubyte * 8)(0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3)),
            5,
        )

        store = c_void_p()
        hr = windll.shell32.SHGetPropertyStoreForWindow(hwnd, byref(iid_ps), byref(store))
        if hr != 0 or not store.value:
            return

        # IPropertyStore vtable: 0=QI, 1=AddRef, 2=Release, 3=GetCount, 4=GetAt, 5=GetValue, 6=SetValue, 7=Commit
        vtable = cast(cast(store, POINTER(c_void_p)).contents, POINTER(c_void_p))
        set_val_fn = ctypes.WINFUNCTYPE(ctypes.c_long, c_void_p, POINTER(PROPERTYKEY), POINTER(PROPVARIANT))(vtable[6])
        commit_fn = ctypes.WINFUNCTYPE(ctypes.c_long, c_void_p)(vtable[7])
        release_fn = ctypes.WINFUNCTYPE(c_ulong, c_void_p)(vtable[2])

        pv = PROPVARIANT()
        pv.vt = 31  # VT_LPWSTR
        pv.val = aumid
        set_val_fn(store, byref(pkey_aumid), byref(pv))
        commit_fn(store)
        release_fn(store)
    except Exception:
        traceback.print_exc()


def apply_native_branding_before_show(window, ico_path: Path) -> None:
    """
    Runs SYNCHRONOUSLY on the WinForms STA thread via `events.before_show`
    AFTER BrowserForm creation and BEFORE `browser.Show()` fires EVENT_OBJECT_SHOW:
    1. Force-creates HWND (`form.Handle`) and writes PKEY_AppUserModel_ID = HugoBirard.ViralStudioHub
       BEFORE the window ever becomes visible (so Seelen UI & Windows Taskbar match our HD icon at t=0ms).
    2. Sets native WinForms `form.Icon` + Win32 `WM_SETICON` (BIG & SMALL) + dark titlebar.
    3. Keeps normal `browser.Show()` + `maximized=True` lifecycle intact so WebView2 always renders!
    """
    if os.name != "nt":
        return
    try:
        from webview.platforms.winforms import BrowserView  # type: ignore

        form = BrowserView.instances.get(window.uid)
        if not form:
            return

        # Setting native WinForms Icon on the UI thread (100% thread-safe)
        if ico_path.is_file():
            try:
                import System.Drawing as Drawing  # type: ignore

                form.Icon = Drawing.Icon(str(ico_path))
            except Exception:
                traceback.print_exc()

        # Accessing form.Handle guarantees HWND exists BEFORE form.Show()
        hwnd = int(form.Handle.ToInt64())
        if not hwnd:
            return

        set_hwnd_aumid(hwnd, APP_UMID)

        user32 = ctypes.windll.user32
        dwmapi = ctypes.windll.dwmapi

        try:
            # Dark titlebar (Windows 10/11)
            val = ctypes.c_int(1)
            dwmapi.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(val), ctypes.sizeof(val))
        except Exception:
            pass

        if ico_path.is_file():
            try:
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
    except Exception:
        traceback.print_exc()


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
                ctypes.windll.user32.ShowWindow(existing, 3)  # SW_MAXIMIZE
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
            maximized=True,
            background_color="#0e0e11",
        )

        def on_before_show(window) -> None:
            apply_native_branding_before_show(window, ico_path)

        # Force synchronous execution on the WinForms STA thread right BEFORE browser.Show()
        win.events.before_show._should_lock = True
        win.events.before_show += on_before_show
        webview.start(gui="edgechromium", private_mode=False, storage_path=str(profile_dir))
    except Exception:
        traceback.print_exc()
        open_fallback_browser()


if __name__ == "__main__":
    main()
