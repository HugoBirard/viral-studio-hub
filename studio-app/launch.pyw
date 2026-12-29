"""
Viral Studio Hub — Lanceur natif sans console (100 % compatible Smart App Control).
Démarre le serveur local Node.js en arrière-plan (port 3456) si besoin,
puis ouvre Viral Studio Hub dans sa propre fenêtre d'application.
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import time
import webbrowser
from pathlib import Path

PORT = 3456
URL = f"http://localhost:{PORT}"


def is_server_listening() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=0.25):
            return True
    except OSError:
        return False


def find_node() -> str:
    candidates = [
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return shutil.which("node") or "node"


def find_app_browser() -> str | None:
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


def main() -> None:
    script_dir = Path(__file__).resolve().parent
    app_dir = script_dir.parent
    server_js = script_dir / "server.mjs"

    if not server_js.is_file():
        return

    if not is_server_listening():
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

    browser = find_app_browser()
    if browser:
        flags = subprocess.DETACHED_PROCESS if os.name == "nt" else 0
        subprocess.Popen(
            [browser, f"--app={URL}", "--window-size=1420,900"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
    else:
        webbrowser.open(URL)


if __name__ == "__main__":
    main()
