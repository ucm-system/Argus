"""Health-probe and state-storage helpers for swe-bench-service.

K8s liveness probes must not depend on uvicorn's event loop or on storage IO:
a blocked event loop used to make kubelet SIGKILL the whole service while
evaluations were still running (#441). The dedicated liveness server below
runs on its own thread/port and never touches SQLite or NFS.
"""
from __future__ import annotations

import http.server
import json
import os
import threading
from pathlib import Path
from typing import Any

# Filesystems that add network round-trips / page-cache waits to SQLite I/O.
# NFS specifically can park threads in nfs_iocounter_wait (D state).
NETWORK_FILESYSTEM_TYPES = {
    "nfs",
    "nfs4",
    "cifs",
    "smb3",
    "smbfs",
    "glusterfs",
    "cephfs",
    "9p",
    "afs",
    "fuse.sshfs",
}


def _unescape_mount_path(value: str) -> str:
    # /proc/mounts encodes space, tab, newline and backslash as octal escapes.
    return (
        value.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
    )


def filesystem_type_from_mounts(mounts_text: str, path: str | Path) -> str | None:
    """Resolve *path* to the longest matching mount point in /proc/mounts text."""
    target = str(path)
    best_mount = ""
    best_type: str | None = None
    for line in mounts_text.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        mount_point = _unescape_mount_path(parts[1])
        fstype = parts[2]
        prefix = mount_point.rstrip("/") + "/"
        if target == mount_point or target.startswith(prefix):
            if len(mount_point) > len(best_mount):
                best_mount = mount_point
                best_type = fstype
    return best_type


def detect_filesystem_type(path: str | Path) -> str | None:
    """Return the filesystem type backing *path* on Linux, or None if unknown."""
    try:
        mounts_text = Path("/proc/mounts").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    return filesystem_type_from_mounts(mounts_text, os.path.realpath(str(path)))


def is_network_filesystem(fstype: str | None) -> bool:
    if not fstype:
        return False
    normalized = fstype.lower()
    return normalized.startswith("nfs") or normalized in NETWORK_FILESYSTEM_TYPES


class _LivenessHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class LivenessServer:
    """Minimal ``GET /healthz`` server on a dedicated port and thread.

    It deliberately has no dependency on FastAPI/uvicorn, SQLite or NFS: as
    long as the Python process can schedule a thread and accept a socket, the
    liveness probe succeeds, even if a storage stall leaves the main event
    loop blocked. Readiness stays on the main port because it reports
    dependency state.
    """

    def __init__(self, host: str, port: int, version: str):
        self.host = host
        self.port = int(port)
        self.version = version
        self._server: _LivenessHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                path = self.path.split("?", 1)[0]
                if path == "/healthz":
                    status = 200
                    payload: dict[str, Any] = {
                        "status": "ok",
                        "service": "swe-bench-service",
                        "version": outer.version,
                    }
                else:
                    status = 404
                    payload = {"error": "not found"}
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        server = _LivenessHTTPServer((self.host, self.port), Handler)
        self._server = server
        # port=0 lets tests (or callers) pick an ephemeral port; expose it.
        self.port = int(server.server_address[1])
        self._thread = threading.Thread(
            target=server.serve_forever, name="swebench-liveness", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        server = self._server
        self._server = None
        if server is not None:
            server.shutdown()
            server.server_close()
        thread = self._thread
        self._thread = None
        if thread is not None:
            thread.join(timeout=2)
