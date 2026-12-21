"""Environment-driven configuration for swe-bench-perf-proxy."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse


class ConfigError(ValueError):
    pass


def _env(name: str, default: str = "") -> str:
    value = os.environ.get(name)
    return default if value is None else value.strip()


def _env_float(name: str, default: float, minimum: float | None = None) -> float:
    raw = _env(name, str(default))
    try:
        value = float(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是数字，得到 {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise ConfigError(f"{name} 必须 >= {minimum}，得到 {value}")
    return value


def _env_int(name: str, default: int, minimum: int | None = None) -> int:
    raw = _env(name, str(default))
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是整数，得到 {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise ConfigError(f"{name} 必须 >= {minimum}，得到 {value}")
    return value


def _env_bool(name: str, default: bool = False) -> bool:
    raw = _env(name, "1" if default else "0").lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    raise ConfigError(f"{name} 必须是布尔值，得到 {raw!r}")


@dataclass(frozen=True)
class ProxyConfig:
    # Required: the real model gateway / PD router base URL.
    upstream_url: str = ""
    data_dir: str = "/var/lib/swe-bench-perf-proxy"
    host: str = "0.0.0.0"
    port: int = 8080

    # Runtime knobs.
    connect_timeout_seconds: float = 10.0
    write_timeout_seconds: float = 60.0
    pool_timeout_seconds: float = 10.0
    read_timeout_seconds: float = 1800.0
    max_connections: int = 200
    max_request_bytes: int = 16 * 1024 * 1024
    max_nonstream_response_bytes: int = 8 * 1024 * 1024

    # Optional auth/secret material. Never written to traces.
    proxy_auth_token: str = ""  # required in X-Swe-Proxy-Token when non-empty
    upstream_authorization: str = ""  # overrides inbound Authorization when set
    tokenizer_path: str = ""  # optional tokenizer.json or model directory

    # route-token -> {task_id, attempt_no, runner_seq, instance_id, agent_run_id, turn}
    routes: dict[str, dict[str, str]] = field(default_factory=dict)

    @classmethod
    def from_env(cls) -> "ProxyConfig":
        routes_raw = _env("PERF_PROXY_ROUTES_JSON")
        routes_file = _env("PERF_PROXY_ROUTES_FILE")
        if routes_raw and routes_file:
            raise ConfigError("PERF_PROXY_ROUTES_JSON 与 PERF_PROXY_ROUTES_FILE 只能配置一个")
        if not routes_raw and routes_file:
            try:
                routes_raw = Path(routes_file).read_text(encoding="utf-8")
            except OSError as exc:
                raise ConfigError(f"无法读取 PERF_PROXY_ROUTES_FILE: {exc}") from exc
        routes: dict[str, dict[str, str]] = {}
        if routes_raw:
            try:
                raw = json.loads(routes_raw)
            except json.JSONDecodeError as exc:
                raise ConfigError(f"PERF_PROXY_ROUTES_JSON 不是合法 JSON：{exc}") from exc
            if not isinstance(raw, dict):
                raise ConfigError("PERF_PROXY_ROUTES_JSON 必须是对象")
            for token, ctx in raw.items():
                if not isinstance(token, str) or not token or "/" in token:
                    raise ConfigError("route token 必须是非空且不含 / 的字符串")
                if not isinstance(ctx, dict):
                    raise ConfigError(f"route {token!r} 的上下文必须是对象")
                routes[token] = {str(k): str(v) for k, v in ctx.items() if v is not None}
        config = cls(
            upstream_url=_env("PERF_PROXY_UPSTREAM_URL"),
            data_dir=_env("PERF_PROXY_DATA_DIR", cls.data_dir),
            host=_env("PERF_PROXY_HOST", cls.host),
            port=_env_int("PERF_PROXY_PORT", cls.port, 1),
            connect_timeout_seconds=_env_float("PERF_PROXY_CONNECT_TIMEOUT_SECONDS", cls.connect_timeout_seconds, 0.1),
            write_timeout_seconds=_env_float("PERF_PROXY_WRITE_TIMEOUT_SECONDS", cls.write_timeout_seconds, 0.1),
            pool_timeout_seconds=_env_float("PERF_PROXY_POOL_TIMEOUT_SECONDS", cls.pool_timeout_seconds, 0.1),
            read_timeout_seconds=_env_float("PERF_PROXY_READ_TIMEOUT_SECONDS", cls.read_timeout_seconds, 0.1),
            max_connections=_env_int("PERF_PROXY_MAX_CONNECTIONS", cls.max_connections, 1),
            max_request_bytes=_env_int("PERF_PROXY_MAX_REQUEST_BYTES", cls.max_request_bytes, 1),
            max_nonstream_response_bytes=_env_int(
                "PERF_PROXY_MAX_NONSTREAM_RESPONSE_BYTES", cls.max_nonstream_response_bytes, 1
            ),
            proxy_auth_token=_env("PERF_PROXY_AUTH_TOKEN"),
            upstream_authorization=_env("PERF_PROXY_UPSTREAM_AUTHORIZATION"),
            tokenizer_path=_env("PERF_PROXY_TOKENIZER_PATH"),
            routes=routes,
        )
        config.validate()
        return config

    def validate(self) -> None:
        if not self.upstream_url:
            raise ConfigError("PERF_PROXY_UPSTREAM_URL 不能为空")
        parsed = urlparse(self.upstream_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ConfigError("PERF_PROXY_UPSTREAM_URL 必须是 http(s)://host[:port][/path]")
        if not self.data_dir:
            raise ConfigError("PERF_PROXY_DATA_DIR 不能为空")
        if not self.host:
            raise ConfigError("PERF_PROXY_HOST 不能为空")
        if self.read_timeout_seconds <= 0 or self.max_connections <= 0:
            raise ConfigError("超时和并发配置必须为正数")
        if self.max_request_bytes <= 0 or self.max_nonstream_response_bytes <= 0:
            raise ConfigError("大小限制必须为正数")
        if self.tokenizer_path and not Path(self.tokenizer_path).exists():
            raise ConfigError(f"PERF_PROXY_TOKENIZER_PATH 不存在：{self.tokenizer_path}")

    def ensure_dirs(self) -> None:
        Path(self.data_dir).mkdir(parents=True, exist_ok=True)

    def context_for(self, route_token: str, headers) -> dict[str, str]:
        ctx: dict[str, str] = dict(self.routes.get(route_token, {}))
        for key, header in (
            ("task_id", "x-swe-task-id"),
            ("attempt_no", "x-swe-attempt-no"),
            ("runner_seq", "x-swe-runner-seq"),
            ("instance_id", "x-swe-instance-id"),
            ("agent_run_id", "x-swe-agent-run-id"),
            ("turn", "x-swe-turn"),
        ):
            value = headers.get(header)
            if value:
                ctx[key] = value
        return ctx
