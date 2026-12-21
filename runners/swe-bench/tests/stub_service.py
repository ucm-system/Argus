#!/usr/bin/env python3
"""In-memory stub of swe-bench-service for runner smoke tests (stdlib only)."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse


class State:
    def __init__(self, args):
        self.args = args
        self.lock = threading.Lock()
        self.evaluations: dict[str, dict] = {}
        self.rollouts: dict[str, dict] = {}
        self.counters = {
            "posts": 0,
            "gets": 0,
            "deletes": 0,
            "logs": 0,
            "auth_fail": 0,
            "canceled": 0,
            "rollout_posts": 0,
            "rollout_execs": 0,
            "rollout_deletes": 0,
        }

    def check_auth(self, handler: BaseHTTPRequestHandler) -> bool:
        header = handler.headers.get("Authorization", "")
        if header != f"Bearer {self.args.token}":
            with self.lock:
                self.counters["auth_fail"] += 1
            return False
        return True

    def make_report(self, evaluation_id: str) -> dict:
        ev = self.evaluations[evaluation_id]
        preds = ev["payload"].get("predictions", [])
        resolved_ids, unresolved_ids, empty_ids = [], [], []
        for pred in preds:
            iid = pred.get("instance_id", "")
            if not (pred.get("model_patch") or "").strip():
                empty_ids.append(iid)
            elif iid.endswith("-fail"):
                unresolved_ids.append(iid)
            else:
                resolved_ids.append(iid)
        submitted = [p.get("instance_id", "") for p in preds]
        total = len(preds)
        failure_reasons = {iid: "tests_failed" for iid in unresolved_ids}
        return {
            "total_instances": total,
            "submitted_instances": len(submitted),
            "completed_instances": len(resolved_ids) + len(unresolved_ids),
            "resolved_instances": len(resolved_ids),
            "unresolved_instances": len(unresolved_ids),
            "infra_failure_instances": 0,
            "ambiguous_failure_instances": 0,
            "empty_patch_instances": len(empty_ids),
            "error_instances": 0,
            "completed_ids": sorted(resolved_ids + unresolved_ids),
            "incomplete_ids": [],
            "empty_patch_ids": sorted(empty_ids),
            "submitted_ids": sorted(submitted),
            "resolved_ids": sorted(resolved_ids),
            "unresolved_ids": sorted(unresolved_ids),
            "infra_failure_ids": [],
            "ambiguous_failure_ids": [],
            "failure_reasons": failure_reasons,
            "error_ids": [],
            "schema_version": 2,
        }

    def make_instances(self, evaluation_id: str) -> list[dict]:
        report = self.make_report(evaluation_id)
        phase = self.evaluations[evaluation_id]["phase"]
        instances = []
        for i, iid in enumerate(report["submitted_ids"]):
            if phase == "succeeded":
                if iid in report["resolved_ids"]:
                    outcome = "resolved"
                elif iid in report["unresolved_ids"]:
                    outcome = "unresolved"
                else:
                    outcome = "empty_patch"
                state = "terminal"
                attempts = 1
            else:
                outcome = None
                state = "running" if i == 0 else "pending"
                attempts = 1 if i == 0 else 0
            instances.append(
                {
                    "instance_id": iid,
                    "state": state,
                    "outcome": outcome,
                    "failure_reason": report["failure_reasons"].get(iid),
                    "infra_failure": False,
                    "attempts": attempts,
                    "duration_ms": (1000 + i * 100) if state == "terminal" else None,
                    "queue_wait_ms": (50 + i * 10) if state == "terminal" else None,
                    "started_at": "2026-12-21T00:00:00Z" if state in {"terminal", "running"} else None,
                    "finished_at": "2026-12-21T00:00:01Z" if state == "terminal" else None,
                    "has_log": state == "terminal",
                    "has_report": state == "terminal" and outcome in {"resolved", "unresolved"},
                }
            )
        return instances

    def view(self, evaluation_id: str) -> dict:
        ev = self.evaluations[evaluation_id]
        report = self.make_report(evaluation_id)
        return {
            "evaluation_id": evaluation_id,
            "phase": ev["phase"],
            "dataset": ev["payload"]["dataset"],
            "max_parallel": ev["payload"].get("max_parallel", 4),
            "timeout_seconds": ev["payload"].get("timeout_seconds", 1800),
            "counts": {
                "total": report["total_instances"],
                "pending": 0 if ev["phase"] == "succeeded" else 1,
                "running": 0,
                "resolved": report["resolved_instances"] if ev["phase"] == "succeeded" else 0,
                "unresolved": report["unresolved_instances"] if ev["phase"] == "succeeded" else 0,
                "empty_patch": report["empty_patch_instances"] if ev["phase"] == "succeeded" else 0,
                "incomplete": 0,
                "error": 0,
                "timeout": 0,
                "infra_failure": 0,
                "ambiguous_failure": 0,
            },
            "error": ev.get("error"),
        }


def make_handler(state: State):
    class Handler(BaseHTTPRequestHandler):
        server_version = "swebench-stub/0.1"

        def log_message(self, fmt, *args):  # noqa: A003 - quiet test server
            return

        def _send(self, status: int, payload, content_type: str = "application/json"):
            if isinstance(payload, (dict, list)):
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            elif isinstance(payload, str):
                body = payload.encode("utf-8")
            else:
                body = payload
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json_body(self):
            length = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self):  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/__counters":
                with state.lock:
                    data = dict(state.counters)
                    data["evaluations"] = list(state.evaluations.keys())
                    data["last_payload"] = (
                        state.evaluations[next(iter(state.evaluations))]["payload"]
                        if state.evaluations
                        else None
                    )
                self._send(200, data)
                return
            if not state.check_auth(self):
                self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                return
            if path == "/healthz":
                self._send(200, {"status": "ok"})
                return
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[:2] == ["v1", "rollout-sessions"]:
                with state.lock:
                    ro = state.rollouts.get(unquote(parts[2]))
                if ro is None:
                    self._send(404, {"error": {"code": "ROLLOUT_NOT_FOUND", "message": "missing"}})
                else:
                    self._send(200, {"rollout_id": ro["rollout_id"], "instance_id": ro["instance_id"],
                                     "pod_name": ro["pod_name"], "phase": "running", "reason": "", "message": ""})
                return
            if len(parts) == 3 and parts[:2] == ["v1", "evaluations"]:
                evaluation_id = unquote(parts[2])
                if evaluation_id not in state.evaluations:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                    return
                with state.lock:
                    state.counters["gets"] += 1
                    ev = state.evaluations[evaluation_id]
                    if ev["phase"] not in {"failed", "canceled", "succeeded"}:
                        ev["polls"] += 1
                        if ev["polls"] < state.args.steps:
                            ev["phase"] = "running"
                        else:
                            ev["phase"] = "succeeded"
                    view = state.view(evaluation_id)
                self._send(200, view)
                return
            if len(parts) == 4 and parts[:2] == ["v1", "evaluations"] and parts[3] == "report":
                evaluation_id = unquote(parts[2])
                ev = state.evaluations.get(evaluation_id)
                if ev is None:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                elif ev["phase"] != "succeeded":
                    self._send(409, {"error": {"code": "EVALUATION_NOT_FINISHED", "message": "not done"}})
                else:
                    self._send(200, state.make_report(evaluation_id))
                return
            if len(parts) == 4 and parts[:2] == ["v1", "evaluations"] and parts[3] == "instances":
                evaluation_id = unquote(parts[2])
                if evaluation_id not in state.evaluations:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                else:
                    self._send(200, {"evaluation_id": evaluation_id, "instances": state.make_instances(evaluation_id)})
                return
            if len(parts) == 6 and parts[:2] == ["v1", "evaluations"] and parts[3] == "instances" and parts[5] == "logs":
                evaluation_id, iid = unquote(parts[2]), unquote(parts[4])
                if evaluation_id not in state.evaluations:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                    return
                with state.lock:
                    state.counters["logs"] += 1
                self._send(200, f"stub log for {iid}\nPASSED test_a\n", "text/plain; charset=utf-8")
                return
            if len(parts) == 7 and parts[:2] == ["v1", "evaluations"] and parts[3] == "instances" and parts[5:] == ["logs", "stream"]:
                evaluation_id, iid = unquote(parts[2]), unquote(parts[4])
                if evaluation_id not in state.evaluations:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                    return
                with state.lock:
                    instances = state.make_instances(evaluation_id)
                    inst = next((x for x in instances if x["instance_id"] == iid), None)
                    state.counters["logs"] += 1
                    phase = state.evaluations[evaluation_id]["phase"]
                if inst is None:
                    self._send(404, {"error": {"code": "INSTANCE_NOT_FOUND", "message": "missing"}})
                    return
                from urllib.parse import parse_qs
                q = parse_qs(parsed.query)
                requested_attempt = q.get("attempt", [None])[0]
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.end_headers()
                def emit(obj):
                    self.wfile.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
                    self.wfile.flush()
                current_attempt = int(inst.get("attempts") or 0)
                if requested_attempt is not None and int(requested_attempt) != current_attempt:
                    emit({"type": "done", "evaluation_id": evaluation_id, "instance_id": iid,
                          "attempt": int(requested_attempt), "current_attempt": current_attempt,
                          "state": inst["state"], "reason": "attempt_changed"})
                    return
                emit({"type": "meta", "evaluation_id": evaluation_id, "instance_id": iid,
                      "attempt": current_attempt, "state": inst["state"], "pod_name": f"stub-{iid}",
                      "evaluation_phase": phase})
                emit({"type": "log", "evaluation_id": evaluation_id, "instance_id": iid,
                      "attempt": current_attempt, "text": f"stub log for {iid}\nPASSED test_a\n",
                      "reset": False})
                emit({"type": "done", "evaluation_id": evaluation_id, "instance_id": iid,
                      "attempt": current_attempt, "state": inst["state"],
                      "outcome": inst.get("outcome"), "reason": "terminal" if inst["state"] == "terminal" else "snapshot"})
                return
            self._send(404, {"error": {"code": "NOT_FOUND", "message": path}})

        def do_POST(self):  # noqa: N802
            parsed = urlparse(self.path)
            parts = parsed.path.strip("/").split("/")
            if parsed.path == "/v1/rollout-sessions":
                if not state.check_auth(self):
                    self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                    return
                try:
                    payload = self._json_body()
                except Exception as exc:  # noqa: BLE001
                    self._send(400, {"error": {"code": "INVALID_REQUEST", "message": str(exc)}})
                    return
                rollout_id, instance_id = payload.get("rollout_id"), payload.get("instance_id")
                if not isinstance(rollout_id, str) or not rollout_id or not isinstance(instance_id, str) or not instance_id:
                    self._send(400, {"error": {"code": "INVALID_ROLLOUT", "message": "missing rollout_id/instance_id"}})
                    return
                with state.lock:
                    state.counters["rollout_posts"] += 1
                    ro = state.rollouts.get(rollout_id)
                    if ro is None:
                        ro = {
                            "rollout_id": rollout_id,
                            "instance_id": instance_id,
                            "pod_name": "stub-rollout-" + rollout_id[:16],
                            "dir": tempfile.mkdtemp(prefix="swe-stub-rollout-"),
                        }
                        state.rollouts[rollout_id] = ro
                self._send(202, {"rollout_id": rollout_id, "instance_id": instance_id,
                                 "pod_name": ro["pod_name"], "phase": "running", "reason": "", "message": ""})
                return
            if len(parts) == 4 and parts[:2] == ["v1", "rollout-sessions"] and parts[3] == "exec":
                if not state.check_auth(self):
                    self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                    return
                rollout_id = unquote(parts[2])
                with state.lock:
                    ro = state.rollouts.get(rollout_id)
                    state.counters["rollout_execs"] += 1
                if ro is None:
                    self._send(404, {"error": {"code": "ROLLOUT_NOT_FOUND", "message": "missing"}})
                    return
                try:
                    payload = self._json_body()
                    command = payload.get("command", "")
                    timeout = int(payload.get("timeout_seconds", 30))
                    proc = subprocess.run(command, shell=True, cwd=ro["dir"], capture_output=True, text=True,
                                          encoding="utf-8", errors="replace", timeout=max(1, min(timeout, 60)))
                    out, err, rc = proc.stdout, proc.stderr, proc.returncode
                except subprocess.TimeoutExpired as exc:
                    out, err, rc = "", f"timeout: {exc}", 124
                except Exception as exc:  # noqa: BLE001
                    out, err, rc = "", f"exec error: {exc}", -1
                self._send(200, {"rollout_id": rollout_id, "output": out + ("\n" + err if err else ""),
                                 "stdout": out, "stderr": err, "returncode": rc, "exception_info": ""})
                return
            if parsed.path != "/v1/evaluations":
                self._send(404, {"error": {"code": "NOT_FOUND", "message": parsed.path}})
                return
            if not state.check_auth(self):
                self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                return
            with state.lock:
                state.counters["posts"] += 1
            if state.args.fail_post_status:
                self._send(
                    state.args.fail_post_status,
                    {"error": {"code": state.args.fail_post_code, "message": "stub forced failure"}},
                )
                return
            try:
                payload = self._json_body()
            except Exception as exc:  # noqa: BLE001
                self._send(400, {"error": {"code": "INVALID_REQUEST", "message": str(exc)}})
                return
            evaluation_id = payload.get("evaluation_id")
            if not isinstance(evaluation_id, str) or not evaluation_id:
                self._send(400, {"error": {"code": "INVALID_EVALUATION_ID", "message": "missing"}})
                return
            with state.lock:
                if evaluation_id not in state.evaluations:
                    state.evaluations[evaluation_id] = {
                        "payload": payload,
                        "phase": "queued",
                        "polls": 0,
                    }
                view = state.view(evaluation_id)
            self._send(202, view)

        def do_DELETE(self):  # noqa: N802
            parsed = urlparse(self.path)
            parts = parsed.path.strip("/").split("/")
            if len(parts) == 3 and parts[:2] == ["v1", "rollout-sessions"]:
                if not state.check_auth(self):
                    self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                    return
                rollout_id = unquote(parts[2])
                with state.lock:
                    ro = state.rollouts.pop(rollout_id, None)
                    state.counters["rollout_deletes"] += 1
                if ro is not None:
                    shutil.rmtree(ro["dir"], ignore_errors=True)
                self._send(200, {"rollout_id": rollout_id, "deleted": True})
                return
            if not (len(parts) == 3 and parts[:2] == ["v1", "evaluations"]):
                self._send(404, {"error": {"code": "NOT_FOUND", "message": parsed.path}})
                return
            if not state.check_auth(self):
                self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "bad token"}})
                return
            evaluation_id = unquote(parts[2])
            with state.lock:
                state.counters["deletes"] += 1
                ev = state.evaluations.get(evaluation_id)
                if ev is None:
                    self._send(404, {"error": {"code": "EVALUATION_NOT_FOUND", "message": "missing"}})
                    return
                if ev["phase"] not in {"succeeded", "failed", "canceled"}:
                    ev["phase"] = "canceled"
                    ev["error"] = "canceled by request"
                    state.counters["canceled"] += 1
                view = state.view(evaluation_id)
            self._send(200, view)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--token", default="test-token")
    parser.add_argument("--steps", type=int, default=2, help="GET evaluations calls before succeeded")
    parser.add_argument("--port-file", default="")
    parser.add_argument("--fail-post-status", type=int, default=0)
    parser.add_argument("--fail-post-code", default="INTERNAL_ERROR")
    args = parser.parse_args()
    state = State(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    port = server.server_address[1]
    if args.port_file:
        with open(args.port_file, "w", encoding="utf-8") as fh:
            fh.write(str(port))
    print(f"STUB_PORT={port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
