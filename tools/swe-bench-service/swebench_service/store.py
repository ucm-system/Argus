"""SQLite persistence for evaluations and per-instance execution state.

The PoC intentionally keeps persistence in SQLite so the service can survive a
restart and resume reconciliation. The schema is private to the service; Argus
never reads it directly.
"""
from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator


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
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  started_at REAL,
  finished_at REAL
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
  created_at REAL NOT NULL,
  started_at REAL,
  finished_at REAL,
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


class Store:
    def __init__(self, path: str | Path):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.path, timeout=30)
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.executescript(SCHEMA)
            conn.commit()
        finally:
            conn.close()

    @contextmanager
    def _connect(self, timeout: float = 30.0) -> Iterator[sqlite3.Connection]:
        # #419: journal_mode=WAL is persistent and set once in __init__.
        # Re-running it per request can wait on the reconciler's write lock
        # and block /readyz (or any async route calling the store) for seconds.
        conn = sqlite3.connect(self.path, timeout=timeout)
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={max(1, int(timeout * 1000))}")
        conn.execute("PRAGMA synchronous=NORMAL")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    @staticmethod
    def _row(row: sqlite3.Row | None) -> dict[str, Any] | None:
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
