"""SQLite/PostgreSQL persistence for evaluations and per-instance execution state.

Production deployments should use PostgreSQL (`SWEBENCH_DATABASE_URL`) per the
design notes; SQLite remains the zero-dependency default for local runs/tests
and must live on a local disk or RWO block volume (never NFS, see #441). The
schema is private to the service; Argus never reads it directly.
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

try:  # Optional at import time so SQLite-only dev environments still work.
    import psycopg2  # type: ignore[import-not-found]
    from psycopg2.extras import RealDictCursor  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - exercised only without the PG driver
    psycopg2 = None  # type: ignore[assignment]
    RealDictCursor = None  # type: ignore[assignment]


# Types are accepted by both SQLite (REAL affinity for DOUBLE PRECISION) and
# PostgreSQL. Timestamps are epoch seconds and need double precision.
SCHEMA = """
CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  phase TEXT NOT NULL,
  dataset_name TEXT NOT NULL,
  dataset_revision TEXT NOT NULL,
  split TEXT NOT NULL,
  max_parallel INTEGER NOT NULL,
  timeout_seconds INTEGER NOT NULL,
  predictions_json TEXT NOT NULL,
  report_json TEXT,
  error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at DOUBLE PRECISION NOT NULL,
  updated_at DOUBLE PRECISION NOT NULL,
  started_at DOUBLE PRECISION,
  finished_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS instances (
  evaluation_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  failure_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  job_name TEXT,
  configmap_name TEXT,
  pod_name TEXT,
  created_at DOUBLE PRECISION NOT NULL,
  started_at DOUBLE PRECISION,
  finished_at DOUBLE PRECISION,
  duration_ms INTEGER,
  queue_wait_ms INTEGER,
  report_json TEXT,
  log_path TEXT,
  error TEXT,
  PRIMARY KEY (evaluation_id, instance_id)
);
CREATE INDEX IF NOT EXISTS idx_instances_eval_state ON instances (evaluation_id, state);
CREATE INDEX IF NOT EXISTS idx_evaluations_phase ON evaluations (phase);
"""

_NAMED_PARAM_RE = re.compile(r":([A-Za-z_][A-Za-z0-9_]*)")


def pg_sql(sql: str, params: Any) -> str:
    """Translate the service's SQLite-placeholder SQL to psycopg2 style."""
    if isinstance(params, dict):
        return _NAMED_PARAM_RE.sub(r"%(\1)s", sql)
    if isinstance(params, (list, tuple)):
        return sql.replace("?", "%s")
    return sql


class _PgConnection:
    """Minimal sqlite3-like adapter over a psycopg2 connection."""

    def __init__(self, raw: Any):
        self.raw = raw

    def execute(self, sql: str, params: Any = None) -> Any:
        cursor = self.raw.cursor(cursor_factory=RealDictCursor)
        cursor.execute(pg_sql(sql, params), params)
        return cursor

    def executemany(self, sql: str, seq: Any) -> Any:
        cursor = self.raw.cursor()
        sample = seq[0] if seq else None
        cursor.executemany(pg_sql(sql, sample), seq)
        return cursor

    def executescript(self, script: str) -> Any:
        # psycopg2 accepts multi-statement scripts when no parameters are used.
        cursor = self.raw.cursor()
        cursor.execute(script)
        return cursor

    def commit(self) -> None:
        self.raw.commit()

    def rollback(self) -> None:
        self.raw.rollback()

    def close(self) -> None:
        self.raw.close()


class Store:
    # Keep a bounded set of warm connections for reuse. On NFS every new
    # sqlite3.connect() incurs an open/page-cache round-trip that can park the
    # calling thread in nfs_iocounter_wait for seconds (#441); reusing
    # connections takes that out of the request path. Extra concurrent callers
    # still get their own connection instead of queueing behind a pool lock.
    MAX_IDLE_CONNECTIONS = 16

    def __init__(
        self,
        path: str | Path | None = None,
        *,
        database_url: str = "",
        max_idle_connections: int | None = None,
    ):
        self.database_url = (database_url or "").strip()
        self._dialect = "postgresql" if self.database_url else "sqlite"
        if self._dialect == "postgresql":
            self.path = str(path) if path is not None else ""
        else:
            if path is None:
                raise ValueError("SQLite Store 需要 path；使用 PostgreSQL 请设置 database_url")
            self.path = str(path)
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._max_idle = (
            self.MAX_IDLE_CONNECTIONS
            if max_idle_connections is None
            else max(0, int(max_idle_connections))
        )
        self._pool: list[Any] = []
        self._pool_lock = threading.Lock()
        self._closed = False
        conn = self._new_connection(timeout=30.0)
        try:
            if self._dialect == "sqlite":
                # #419: journal_mode=WAL is persistent and set once in __init__.
                # Re-running it per request can wait on the reconciler's write lock
                # and block /readyz (or any async route calling the store) for seconds.
                conn.execute("PRAGMA journal_mode=WAL")
            # PostgreSQL/Postgres deployments should use a dedicated database (or
            # schema) for this service; the schema is created idempotently here.
            conn.executescript(SCHEMA)
            conn.commit()
        except BaseException:
            self._close_connection(conn)
            raise
        # Keep the setup connection warm so the first request does not reopen
        # the database file/connection.
        if self._max_idle > 0:
            self._pool.append(conn)
        else:
            self._close_connection(conn)

    def _new_connection(self, timeout: float) -> Any:
        timeout_ms = max(1, int(timeout * 1000))
        if self._dialect == "postgresql":
            if psycopg2 is None or RealDictCursor is None:
                raise RuntimeError(
                    "SWEBENCH_DATABASE_URL 需要 psycopg2-binary（requirements.txt 已包含）"
                )
            raw = psycopg2.connect(
                self.database_url,
                connect_timeout=max(1, int(timeout)),
            )
            conn = _PgConnection(raw)
            try:
                conn.execute(f"SET statement_timeout = {timeout_ms}")
            except BaseException:
                self._close_connection(conn)
                raise
            return conn
        # Connections are borrowed by one thread at a time, but may be created
        # by one worker and reused/closed by another (thread pool churn).
        conn = sqlite3.connect(self.path, timeout=timeout, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={timeout_ms}")
        # synchronous is per-connection (unlike journal_mode); set it once here.
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    @staticmethod
    def _close_connection(conn: Any) -> None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass

    def _borrow_connection(self, timeout: float) -> Any:
        conn: Any = None
        with self._pool_lock:
            if self._pool:
                conn = self._pool.pop()
        if conn is None:
            return self._new_connection(timeout)
        try:
            if self._dialect == "postgresql":
                # statement_timeout is per-session; reset it for the caller's
                # timeout (readyz uses 1s, normal operations 30s).
                conn.execute(f"SET statement_timeout = {max(1, int(timeout * 1000))}")
            else:
                # busy_timeout is an in-memory connection setting (no disk IO);
                # apply the caller's timeout before handing the connection out.
                conn.execute(f"PRAGMA busy_timeout={max(1, int(timeout * 1000))}")
        except Exception:  # noqa: BLE001
            self._close_connection(conn)
            return self._new_connection(timeout)
        return conn

    def _release_connection(self, conn: Any, *, healthy: bool) -> None:
        if healthy:
            try:
                # Clears any open transaction or aborted state; harmless after commit.
                conn.rollback()
            except Exception:  # noqa: BLE001
                healthy = False
        if not healthy:
            self._close_connection(conn)
            return
        with self._pool_lock:
            if not self._closed and len(self._pool) < self._max_idle:
                self._pool.append(conn)
                return
        self._close_connection(conn)

    def close(self) -> None:
        with self._pool_lock:
            self._closed = True
            connections = self._pool
            self._pool = []
        for conn in connections:
            self._close_connection(conn)

    @contextmanager
    def _connect(self, timeout: float = 30.0) -> Iterator[Any]:
        conn = self._borrow_connection(timeout)
        healthy = True
        try:
            yield conn
            conn.commit()
        except BaseException:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                healthy = False
            raise
        finally:
            self._release_connection(conn, healthy=healthy)

    @staticmethod
    def _row(row: Any) -> dict[str, Any] | None:
        if row is None:
            return None
        return dict(row)

    # ---------------------------------------------------------------- evaluations
    def get_evaluation(self, evaluation_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            return self._row(conn.execute("SELECT * FROM evaluations WHERE id=?", (evaluation_id,)).fetchone())

    def list_evaluations(self, timeout: float = 30.0) -> list[dict[str, Any]]:
        with self._connect(timeout=timeout) as conn:
            return [dict(r) for r in conn.execute("SELECT * FROM evaluations ORDER BY created_at").fetchall()]

    def create_evaluation(self, evaluation: dict[str, Any], instances: list[dict[str, Any]]) -> None:
        with self._connect() as conn:
            if self._dialect == "sqlite":
                conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """INSERT INTO evaluations
                   (id, request_hash, phase, dataset_name, dataset_revision, split,
                    max_parallel, timeout_seconds, predictions_json, report_json, error,
                    cancel_requested, created_at, updated_at, started_at, finished_at)
                   VALUES (:id, :request_hash, :phase, :dataset_name, :dataset_revision, :split,
                           :max_parallel, :timeout_seconds, :predictions_json, :report_json, :error,
                           0, :created_at, :updated_at, :started_at, :finished_at)""",
                evaluation,
            )
            conn.executemany(
                """INSERT INTO instances
                   (evaluation_id, instance_id, seq, state, outcome, failure_reason, attempts,
                    job_name, configmap_name, pod_name, created_at, started_at, finished_at,
                    duration_ms, queue_wait_ms, report_json, log_path, error)
                   VALUES (:evaluation_id, :instance_id, :seq, :state, :outcome, :failure_reason, 0,
                           :job_name, :configmap_name, :pod_name, :created_at, :started_at, :finished_at,
                           :duration_ms, :queue_wait_ms, :report_json, :log_path, :error)""",
                instances,
            )

    def update_evaluation(self, evaluation_id: str, **fields: Any) -> None:
        if not fields:
            return
        fields["updated_at"] = time.time()
        columns = ", ".join(f"{name}=?" for name in fields)
        values = list(fields.values()) + [evaluation_id]
        with self._connect() as conn:
            conn.execute(f"UPDATE evaluations SET {columns} WHERE id=?", values)

    # ---------------------------------------------------------------- instances
    def list_instances(self, evaluation_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM instances WHERE evaluation_id=? ORDER BY seq", (evaluation_id,)
            ).fetchall()
            return [dict(r) for r in rows]

    def get_instance(self, evaluation_id: str, instance_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            return self._row(
                conn.execute(
                    "SELECT * FROM instances WHERE evaluation_id=? AND instance_id=?",
                    (evaluation_id, instance_id),
                ).fetchone()
            )

    def update_instance(self, evaluation_id: str, instance_id: str, **fields: Any) -> None:
        if not fields:
            return
        columns = ", ".join(f"{name}=?" for name in fields)
        values = list(fields.values()) + [evaluation_id, instance_id]
        with self._connect() as conn:
            conn.execute(
                f"UPDATE instances SET {columns} WHERE evaluation_id=? AND instance_id=?", values
            )

    def list_instances_by_state(self, state: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM instances WHERE state=? ORDER BY created_at, seq", (state,)
            ).fetchall()
            return [dict(r) for r in rows]

    def count_state(self, evaluation_id: str, state: str) -> int:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM instances WHERE evaluation_id=? AND state=?",
                (evaluation_id, state),
            ).fetchone()
            return int(row["n"])

    def count_all_running(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS n FROM instances WHERE state='running'").fetchone()
            return int(row["n"])

    @staticmethod
    def decode_json(value: str | None) -> Any:
        if not value:
            return None
        return json.loads(value)
