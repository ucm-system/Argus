"""Per-Runner embedded LLM performance proxy.

The proxy runs inside the Runner container on loopback only. It is not a
separate Kubernetes Deployment: each Runner owns its proxy, upstream URL,
request trace and summary, so Runner attempts can never share proxy state.
"""
from __future__ import annotations

import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

try:
    import perf_proxy  # type: ignore[import-not-found]
except ImportError:  # local source checkout without copied package
    _local_proxy = RUNNER_DIR.parents[1] / "tools" / "swe-bench-perf-proxy"
    if str(_local_proxy) not in sys.path:
        sys.path.insert(0, str(_local_proxy))
    import perf_proxy  # type: ignore[import-not-found]

from perf_proxy.app import create_app
from perf_proxy.config import ProxyConfig


class EmbeddedProxyError(RuntimeError):
    pass


def normalize_upstream_url(url: str) -> str:
    """Accept both ``http://host[:port]`` and ``.../v1`` model base URLs.

    The proxy forwards the incoming ``/v1/...`` path verbatim, so an upstream
    base ending in ``/v1`` would otherwise produce ``/v1/v1/...`` (issue #416).
    Deploy runners commonly export ``AG_SERVED_URL`` with the ``/v1`` suffix.
    """
    text = str(url or "").strip()
    parsed = urlsplit(text)
    path = parsed.path.rstrip("/")
    if path.endswith("/v1"):
        path = path[:-3]
    return urlunsplit((parsed.scheme, parsed.netloc, path, parsed.query, parsed.fragment))


class EmbeddedPerfProxy:
    """Run the transparent streaming proxy on a loopback port in this process."""

    def __init__(
        self,
        *,
        upstream_url: str,
        data_dir: Path | str,
        tokenizer_path: str = "",
        request_timeout_seconds: int = 1800,
        max_connections: int = 200,
    ) -> None:
        self.upstream_url = normalize_upstream_url(upstream_url)
        self.data_dir = Path(data_dir)
        self.tokenizer_path = tokenizer_path
        self.request_timeout_seconds = max(1, int(request_timeout_seconds))
        self.max_connections = max(1, int(max_connections))
        self._server: Any = None
        self._thread: threading.Thread | None = None
        self.port = 0

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def api_base(self) -> str:
        return f"{self.base_url}/v1"

    def _free_port(self) -> int:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        port = int(sock.getsockname()[1])
        sock.close()
        return port

    def start(self, timeout: float = 30.0) -> "EmbeddedPerfProxy":
        if self._thread is not None:
            return self
        import uvicorn

        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.port = self._free_port()
        config = ProxyConfig(
            upstream_url=self.upstream_url,
            data_dir=str(self.data_dir),
            host="127.0.0.1",
            port=self.port,
            tokenizer_path=self.tokenizer_path,
            read_timeout_seconds=float(max(1800, self.request_timeout_seconds)),
            max_connections=self.max_connections,
            proxy_auth_token="",
            upstream_authorization="",
        )
        config.validate()
        app = create_app(config)
        uv_config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=self.port,
            log_level="warning",
            access_log=False,
            lifespan="on",
        )
        server = uvicorn.Server(uv_config)
        server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self._server = server
        thread = threading.Thread(target=server.run, name="swe-bench-embedded-proxy", daemon=True)
        self._thread = thread
        thread.start()
        deadline = time.monotonic() + max(1.0, timeout)
        while time.monotonic() < deadline:
            if getattr(server, "started", False):
                return self
            if not thread.is_alive():
                break
            time.sleep(0.03)
        self.stop()
        raise EmbeddedProxyError(
            f"embedded perf proxy failed to start on 127.0.0.1:{self.port} (upstream={self.upstream_url})"
        )

    def stop(self) -> None:
        server, thread = self._server, self._thread
        self._server = None
        self._thread = None
        if server is not None:
            try:
                server.should_exit = True
            except Exception:  # noqa: BLE001
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)

    def __enter__(self) -> "EmbeddedPerfProxy":
        return self.start()

    def __exit__(self, exc_type, exc, tb) -> None:  # noqa: ANN001
        self.stop()
