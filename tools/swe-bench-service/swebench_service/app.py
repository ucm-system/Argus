"""HTTP API for swe-bench-service (FastAPI/uvicorn)."""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import sqlite3
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse

from . import __version__
from .config import Settings
from .core import SweBenchCore
from .dataset import DatasetRegistry
from .errors import ServiceError
from .grader import Grader
from .health import LivenessServer, detect_filesystem_type, is_network_filesystem
from .k8s_executor import KubernetesJobBackend
from .rollout import RolloutManager
from .store import Store

logger = logging.getLogger("swebench_service")


def _error_response(exc: ServiceError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": {"code": exc.code, "message": exc.message, "detail": exc.detail}},
    )


def _is_transient_db_error(exc: Exception) -> bool:
    """SQLite busy/locked or PostgreSQL statement-timeout/lock contention."""
    if isinstance(exc, sqlite3.OperationalError):
        message = str(exc).lower()
        return "lock" in message or "busy" in message
    return type(exc).__name__ in {"QueryCanceled", "LockNotAvailable", "DeadlockDetected"}


def create_app(core: SweBenchCore, settings: Settings | None = None, *, start_worker: bool | None = None) -> FastAPI:
    settings = settings or core.settings
    if start_worker is None:
        start_worker = bool(settings.background_worker)
    request_counts: Counter[tuple[str, str, int]] = Counter()
    request_seconds: defaultdict[tuple[str, str], float] = defaultdict(float)
    request_duration_count: Counter[tuple[str, str]] = Counter()
    # K8s log reads for live streams run in their own small pool (#419):
    # a slow/failed log stream can never starve FastAPI's request worker pool
    # or block the event loop that serves /readyz.
    log_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="swebench-log")
    # Readiness has its own executor so it cannot queue behind slow K8s log
    # reads or synchronous API workers (#419). The check itself is bounded.
    ready_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="swebench-ready")
    state_filesystem = detect_filesystem_type(settings.data_dir)
    state_filesystem_is_network = is_network_filesystem(state_filesystem)
    using_postgres = bool(settings.database_url)
    if state_filesystem_is_network:
        if using_postgres:
            logger.warning(
                "SWEBENCH_DATA_DIR=%s is on network filesystem %s; SQLite state is disabled "
                "(using PostgreSQL via SWEBENCH_DATABASE_URL), but log/report file IO may still "
                "be slow (#441). Prefer local disk or RWO block storage.",
                settings.data_dir,
                state_filesystem,
            )
        else:
            logger.warning(
                "SWEBENCH_DATA_DIR=%s is on network filesystem %s; SQLite state on "
                "NFS/network storage can stall threads in nfs_iocounter_wait (#441). "
                "Use local disk or RWO block storage for the state PVC, or configure "
                "SWEBENCH_DATABASE_URL to use PostgreSQL.",
                settings.data_dir,
                state_filesystem,
            )
    logger.info("state store backend: %s", "postgresql" if using_postgres else "sqlite")

    def sweep_rollouts() -> None:
        try:
            removed = rollouts.reap_stale()
            if removed:
                logger.info("rollout GC removed %d stale pod(s)", removed)
        except Exception:  # noqa: BLE001
            logger.exception("rollout GC failed")

    def worker_loop(stop: threading.Event) -> None:
        interval = max(0.05, float(settings.reconcile_interval_seconds))
        # #425: compensate for Runner crashes / failed DELETE / service restart
        # immediately at startup, then sweep on the GC interval.
        sweep_rollouts()
        last_rollout_gc = time.monotonic()
        while not stop.wait(interval):
            try:
                core.tick()
            except Exception:  # noqa: BLE001
                logger.exception("reconcile worker failed")
            now = time.monotonic()
            if now - last_rollout_gc >= max(1.0, float(settings.gc_interval_seconds)):
                sweep_rollouts()
                last_rollout_gc = time.monotonic()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # #441: liveness is served from a dedicated thread/port so a blocked
        # event loop or SQLite/NFS stall cannot make kubelet SIGKILL the pod.
        liveness_server: LivenessServer | None = None
        if settings.health_port > 0:
            liveness_server = LivenessServer("0.0.0.0", settings.health_port, __version__)
            liveness_server.start()
            logger.info("dedicated liveness server listening on 0.0.0.0:%s", liveness_server.port)
        stop = threading.Event()
        thread: threading.Thread | None = None
        if start_worker:
            thread = threading.Thread(target=worker_loop, args=(stop,), name="swebench-reconciler", daemon=True)
            thread.start()
        try:
            yield
        finally:
            stop.set()
            if thread is not None:
                thread.join(timeout=5)
            log_executor.shutdown(wait=False, cancel_futures=True)
            ready_executor.shutdown(wait=False, cancel_futures=True)
            if liveness_server is not None:
                liveness_server.stop()

    app = FastAPI(
        title="swe-bench-service",
        version=__version__,
        lifespan=lifespan,
        docs_url="/docs",
        openapi_url="/openapi.json",
    )
    app.state.core = core
    app.state.settings = settings
    rollouts = RolloutManager(settings, core.dataset, core.backend)
    app.state.rollouts = rollouts

    @app.middleware("http")
    async def observe_requests(request: Request, call_next):
        started = time.perf_counter()
        response = await call_next(request)
        elapsed = time.perf_counter() - started
        route = request.scope.get("route")
        path = getattr(route, "path", request.url.path)
        key = (request.method, str(path))
        request_counts[(request.method, str(path), response.status_code)] += 1
        request_seconds[key] += elapsed
        request_duration_count[key] += 1
        return response

    @app.exception_handler(ServiceError)
    async def handle_service_error(_request: Request, exc: ServiceError):
        return _error_response(exc)

    def require_auth(authorization: str | None = Header(default=None)) -> None:
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="missing bearer token")
        token = authorization[len("Bearer ") :].strip()
        if not token or not hmac.compare_digest(token, settings.service_token):
            raise HTTPException(status_code=401, detail="invalid bearer token")

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "service": "swe-bench-service", "version": __version__}

    @app.get("/readyz")
    async def readyz() -> JSONResponse:
        db_busy = False
        try:
            loop = asyncio.get_running_loop()
            await asyncio.wait_for(
                loop.run_in_executor(ready_executor, lambda: core.store.list_evaluations(timeout=1.0)),
                timeout=3.0,
            )
        except asyncio.TimeoutError:
            # The event loop is responsive; a transient busy DB must not make
            # K8s mark this pod unready during normal evaluation writes (#419).
            db_busy = True
        except Exception as exc:  # noqa: BLE001
            if _is_transient_db_error(exc):
                db_busy = True
            else:
                return JSONResponse(status_code=503, content={"status": "not_ready", "error": str(exc)})
        payload: dict[str, Any] = {
            "status": "ready",
            "version": __version__,
            "dataset": settings.dataset_name,
            "dataset_revision": settings.dataset_revision,
            "instances": len(core.dataset),
            "database": "postgresql" if using_postgres else "sqlite",
        }
        if state_filesystem:
            payload["state_filesystem"] = state_filesystem
        if state_filesystem_is_network:
            if using_postgres:
                payload["warnings"] = [
                    f"state directory {settings.data_dir} is on network filesystem {state_filesystem}; "
                    "log/report file IO may be slow"
                ]
            else:
                payload["warnings"] = [
                    f"state directory {settings.data_dir} is on network filesystem {state_filesystem}; "
                    "use local disk or RWO block storage, or configure SWEBENCH_DATABASE_URL (#441)"
                ]
        if db_busy:
            payload["db"] = "busy"
        return JSONResponse(payload)

    @app.get("/metrics", response_class=PlainTextResponse)
    def metrics() -> str:
        lines = [core.metrics_text().rstrip()]
        lines.append("# HELP swebench_service_requests_total HTTP API requests.")
        lines.append("# TYPE swebench_service_requests_total counter")
        for (method, path, code), count in sorted(request_counts.items()):
            lines.append(
                f'swebench_service_requests_total{{method="{method}",path="{path}",code="{code}"}} {count}'
            )
        lines.append("# HELP swebench_service_request_duration_seconds_sum HTTP API request duration sum.")
        lines.append("# TYPE swebench_service_request_duration_seconds_sum counter")
        for (method, path), value in sorted(request_seconds.items()):
            lines.append(
                f'swebench_service_request_duration_seconds_sum{{method="{method}",path="{path}"}} {value:.6f}'
            )
        lines.append("# HELP swebench_service_request_duration_seconds_count HTTP API request duration count.")
        lines.append("# TYPE swebench_service_request_duration_seconds_count counter")
        for (method, path), count in sorted(request_duration_count.items()):
            lines.append(
                f'swebench_service_request_duration_seconds_count{{method="{method}",path="{path}"}} {count}'
            )
        return "\n".join(lines) + "\n"

    @app.post("/v1/evaluations")
    def create_evaluation(
        payload: dict[str, Any] = Body(...),
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        _: None = Depends(require_auth),
    ) -> JSONResponse:
        view = core.submit(payload, idempotency_key=idempotency_key)
        return JSONResponse(status_code=202, content=view)

    @app.get("/v1/evaluations/{evaluation_id}")
    def get_evaluation(evaluation_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return core.get_evaluation_view(evaluation_id)

    @app.get("/v1/evaluations/{evaluation_id}/instances")
    def list_instances(evaluation_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return core.list_instances_view(evaluation_id)

    @app.get("/v1/evaluations/{evaluation_id}/report")
    def get_report(evaluation_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return core.get_report(evaluation_id)

    @app.get("/v1/evaluations/{evaluation_id}/instances/{instance_id}/logs", response_class=PlainTextResponse)
    def get_logs(evaluation_id: str, instance_id: str, _: None = Depends(require_auth)) -> str:
        return core.get_logs(evaluation_id, instance_id)

    @app.get("/v1/evaluations/{evaluation_id}/instances/{instance_id}/logs/stream")
    async def stream_logs(
        evaluation_id: str,
        instance_id: str,
        follow: bool = True,
        attempt: int | None = None,
        _: None = Depends(require_auth),
        ) -> StreamingResponse:
        # #441: validation reads SQLite; never run it on uvicorn's event loop.
        await asyncio.to_thread(core.validate_log_stream_target, evaluation_id, instance_id)

        async def ndjson():
            async for event in core.stream_instance_logs_async(
                evaluation_id, instance_id, attempt=attempt, follow=follow, executor=log_executor
            ):
                yield json.dumps(event, ensure_ascii=False) + "\n"

        return StreamingResponse(
            ndjson(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.delete("/v1/evaluations/{evaluation_id}")
    def cancel_evaluation(evaluation_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return core.cancel_evaluation(evaluation_id)

    @app.post("/v1/rollout-sessions")
    def create_rollout_session(
        payload: dict[str, Any] = Body(...), _: None = Depends(require_auth)
    ) -> JSONResponse:
        return JSONResponse(status_code=202, content=rollouts.create(payload))

    @app.get("/v1/rollout-sessions/{rollout_id}")
    def get_rollout_session(rollout_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return rollouts.get(rollout_id)

    @app.post("/v1/rollout-sessions/{rollout_id}/exec")
    def exec_rollout_session(
        rollout_id: str, payload: dict[str, Any] = Body(...), _: None = Depends(require_auth)
    ) -> dict[str, Any]:
        return rollouts.exec(rollout_id, payload)

    @app.delete("/v1/rollout-sessions/{rollout_id}")
    def delete_rollout_session(rollout_id: str, _: None = Depends(require_auth)) -> dict[str, Any]:
        return rollouts.delete(rollout_id)

    return app


def create_app_from_env() -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = Settings.from_env()
    settings.ensure_dirs()
    dataset = DatasetRegistry(
        settings.dataset_path, settings.dataset_name, settings.dataset_revision
    )
    store = Store(
        Path(settings.data_dir) / "state.sqlite3",
        database_url=settings.database_url,
    )
    backend = KubernetesJobBackend(settings)
    grader = Grader()
    core = SweBenchCore(settings, dataset, store, backend, grader)
    return create_app(core, settings)
