from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from swebench_service.app import create_app  # noqa: E402
from swebench_service.bundle import build_bundle, parse_entry_sentinel  # noqa: E402
from swebench_service.config import Settings  # noqa: E402
from swebench_service.core import SweBenchCore  # noqa: E402
from swebench_service.errors import ServiceError  # noqa: E402
from swebench_service.health import (  # noqa: E402
    LivenessServer,
    filesystem_type_from_mounts,
    is_network_filesystem,
)
from swebench_service.k8s_executor import KubernetesJobBackend  # noqa: E402
from swebench_service.k8s_executor import (  # noqa: E402
    InstanceJobSpec,
    JobNotFound,
    JobStatus,
    RolloutPodSpec,
    RolloutPodStatus,
    render_configmap_body,
    render_job_body,
    render_rollout_pod_body,
    rewrite_image_ref,
)
from swebench_service.rollout import RolloutManager  # noqa: E402
from swebench_service import store as store_module  # noqa: E402
from swebench_service.store import Store, pg_sql  # noqa: E402


def make_instance(iid: str) -> dict:
    return {
        "instance_id": iid,
        "repo": "demo/repo",
        "version": "1.0",
        "image": f"swebench/sweb.eval.x86_64.{iid.replace('__', '_1776_')}:latest",
        "eval_script": "#!/bin/bash\nset -uxo pipefail\necho '>>>>> Start Test Output'\necho TEST\necho '>>>>> End Test Output'\n",
        "log_parser": "parse_log_pytest",
        "eval_type": "pass_and_fail",
        "FAIL_TO_PASS": ["test_a"],
        "PASS_TO_PASS": ["test_b"],
        "patch": "",
        "test_patch": "",
    }


class FakeDataset:
    split = "test"

    def __init__(self, ids: list[str]):
        self._items = {iid: make_instance(iid) for iid in ids}
        self._order = list(ids)

    def __len__(self):
        return len(self._items)

    @property
    def ids(self):
        return list(self._order)

    def get(self, iid):
        item = self._items.get(iid)
        return dict(item) if item else None

    def ordered_ids(self, subset=None):
        if subset is None:
            return list(self._order)
        wanted = set(subset)
        return [iid for iid in self._order if iid in wanted]


class FakeGrader:
    tier_environment = "environment"

    def eval_script(self, instance):
        return instance["eval_script"]

    def grade(self, instance, prediction, log_path):
        text = Path(log_path).read_text(encoding="utf-8")
        resolved = "GRADER_PASS" in text
        return {
            "patch_is_None": False,
            "patch_exists": True,
            "patch_successfully_applied": True,
            "resolved": resolved,
            "infra_failure": False,
        }

    def classify(self, log_path):
        text = Path(log_path).read_text(encoding="utf-8")
        if "INFRA_ENV" in text:
            return ("environment_error", "environment")
        if "AMBIG_FAIL" in text:
            return ("ambiguous_error", "ambiguous")
        return None


class FakeBackend:
    def __init__(self):
        self.jobs: dict[str, dict] = {}
        self.cleaned: list[tuple[str | None, str | None]] = []
        self.created: list[InstanceJobSpec] = []
        self.orphans: set[str] = set()
        self.rollout_pods: dict[str, dict] = {}
        self.rollout_created: list[RolloutPodSpec] = []
        self.rollout_execs: list[dict] = []
        self.rollout_deleted: list[str] = []

    def create_instance_job(self, spec: InstanceJobSpec) -> None:
        self.created.append(spec)
        self.jobs[spec.job_name] = {
            "status": JobStatus("pending"),
            "logs": "",
            "configmap_name": spec.configmap_name,
        }

    def get_job_status(self, job_name: str) -> JobStatus:
        if job_name not in self.jobs:
            raise JobNotFound(job_name)
        return self.jobs[job_name]["status"]

    def finish(self, job_name: str, state: str, logs: str, reason: str = "", message: str = "") -> None:
        self.jobs[job_name]["logs"] = logs
        self.jobs[job_name]["status"] = JobStatus(state, reason, message, "pod-" + job_name)

    def read_logs(self, job_name: str) -> str:
        return self.jobs.get(job_name, {}).get("logs", "")

    def cleanup_instance(self, job_name, configmap_name) -> None:
        self.cleaned.append((job_name, configmap_name))
        if job_name:
            self.jobs.pop(job_name, None)
        self.orphans.discard(job_name)

    def list_managed_job_names(self):
        return list(self.jobs.keys()) + sorted(self.orphans)

    def list_managed_rollout_pods(self):
        return [
            {"name": name, "created_at": data.get("created_at", 0.0)}
            for name, data in self.rollout_pods.items()
        ]

    def create_rollout_pod(self, spec: RolloutPodSpec) -> None:
        self.rollout_created.append(spec)
        self.rollout_pods.setdefault(spec.pod_name, {"status": RolloutPodStatus("running"), "spec": spec})

    def get_rollout_pod_status(self, pod_name: str) -> RolloutPodStatus:
        if pod_name not in self.rollout_pods:
            raise JobNotFound(pod_name)
        return self.rollout_pods[pod_name]["status"]

    def exec_rollout_command(self, pod_name: str, command: str, cwd: str, timeout_seconds: int) -> dict:
        if pod_name not in self.rollout_pods:
            raise JobNotFound(pod_name)
        self.rollout_execs.append({"pod": pod_name, "command": command, "cwd": cwd, "timeout": timeout_seconds})
        return {"output": f"ran:{command}", "stdout": f"ran:{command}", "stderr": "", "returncode": 0, "exception_info": ""}

    def delete_rollout_pod(self, pod_name: str) -> None:
        self.rollout_deleted.append(pod_name)
        self.rollout_pods.pop(pod_name, None)


def ok_log(extra: str = "GRADER_PASS") -> str:
    return (
        "some eval output\n"
        f"{extra}\n"
        "__SWEBENCH_ENTRY__ patch_apply=ok\n"
        "__SWEBENCH_ENTRY__ eval_exit_code=0 timed_out=false\n"
    )


class Clock:
    def __init__(self, value: float = 1000.0):
        self.value = value

    def __call__(self) -> float:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value += seconds


class CoreTestBase(unittest.TestCase):
    ids = ["demo__repo-1", "demo__repo-2", "demo__repo-3"]

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = Settings(
            service_token="test-token",
            data_dir=str(Path(self.tmp.name) / "data"),
            background_worker=False,
            default_max_parallel=2,
            max_parallel_limit=4,
            max_concurrent_pods=2,
            max_instance_retries=1,
            max_timeout_seconds=7200,
            gc_interval_seconds=999999,
            job_not_found_grace_seconds=0,
        )
        self.settings.ensure_dirs()
        self.dataset = FakeDataset(self.ids)
        self.store = Store(Path(self.settings.data_dir) / "state.sqlite3")
        self.addCleanup(self.store.close)
        self.backend = FakeBackend()
        self.grader = FakeGrader()
        self.clock = Clock()
        self.core = SweBenchCore(
            self.settings, self.dataset, self.store, self.backend, self.grader, clock=self.clock
        )

    def payload(self, evaluation_id="eval-1", *ids, patches=None, **extra):
        patches = patches or {}
        predictions = [
            {
                "instance_id": iid,
                "model_name_or_path": "demo-model",
                "model_patch": patches.get(iid, f"diff --git a/x b/x\n+{iid}\n"),
            }
            for iid in ids
        ]
        body = {
            "evaluation_id": evaluation_id,
            "dataset": {
                "name": "SWE-bench_Verified",
                "revision": self.settings.dataset_revision,
                "split": "test",
            },
            "predictions": predictions,
            "max_parallel": 2,
            "timeout_seconds": 1800,
        }
        body.update(extra)
        return body


class CoreFlowTests(CoreTestBase):
    def test_all_empty_patch_submit_immediately_finalizes_with_report(self) -> None:
        """Issue #11: all-empty-patch submit must populate report_json instead of 409."""
        body = self.payload(
            "eval-all-empty",
            "demo__repo-1",
            "demo__repo-2",
            patches={"demo__repo-1": "", "demo__repo-2": "   \n"},
        )
        view = self.core.submit(body, idempotency_key="eval-all-empty")
        self.assertEqual(view["phase"], "succeeded")
        self.assertEqual(view["counts"]["total"], 2)
        self.assertEqual(view["counts"]["pending"], 0)
        self.assertEqual(view["counts"]["empty_patch"], 2)
        self.assertIsNotNone(view["finished_at"])
        report = self.core.get_report("eval-all-empty")
        self.assertEqual(report["total_instances"], 2)
        self.assertEqual(report["resolved_instances"], 0)
        self.assertEqual(report["empty_patch_instances"], 2)
        self.assertEqual(report["completed_instances"], 0)
        self.assertEqual(len(self.backend.created), 0)

    def test_default_max_parallel_omitted_starts_four_concurrent_jobs(self) -> None:
        # Default max_parallel is 4 and must really launch 4 isolated Jobs in
        # one reconcile tick when the payload omits max_parallel.
        settings = replace(
            self.settings,
            default_max_parallel=4,
            max_parallel_limit=500,
            max_concurrent_pods=500,
        )
        ids = ["demo__repo-1", "demo__repo-2", "demo__repo-3", "demo__repo-4"]
        self.dataset = FakeDataset(ids)
        core = SweBenchCore(
            settings, self.dataset, self.store, self.backend, self.grader, clock=self.clock
        )
        body = self.payload("eval-default-four", *ids)
        body.pop("max_parallel")
        view = core.submit(body)
        self.assertEqual(view["max_parallel"], 4)
        core.tick()
        self.assertEqual(len(self.backend.created), 4, "默认 max_parallel=4 应同时创建 4 个实例 Job")
        self.assertEqual(len({spec.job_name for spec in self.backend.created}), 4)
        self.assertEqual(len(self.backend.jobs), 4)

    def test_parallel_evaluation_jobs_and_queue_advance(self) -> None:
        # SWE-bench harness supports parallel instances; the service runs one
        # isolated K8s Job per instance up to min(max_parallel, global cap).
        body = self.payload("eval-parallel", "demo__repo-1", "demo__repo-2", "demo__repo-3")
        body["max_parallel"] = 2
        self.core.submit(body)
        self.core.tick()
        self.assertEqual(len(self.backend.created), 2, "max_parallel=2 应同时创建 2 个实例 Job")
        first_names = [spec.job_name for spec in self.backend.created]
        self.assertEqual(len(set(first_names)), 2)
        self.assertEqual(len(self.backend.jobs), 2)
        # Finish one; next tick must clean it and start the third concurrently.
        job = next(iter(self.backend.jobs))
        self.backend.finish(job, "succeeded", ok_log())
        self.clock.advance(3)
        self.core.tick()
        self.assertEqual(len(self.backend.created), 3, "一个实例完成后应补位启动下一个")
        self.assertEqual(len({spec.job_name for spec in self.backend.created}), 3)
        self.assertEqual(len(self.backend.jobs), 2, "同时运行的实例 Job 仍不超过 max_parallel=2")
        for j in list(self.backend.jobs):
            self.backend.finish(j, "succeeded", ok_log())
        self.clock.advance(3)
        self.core.tick()
        self.assertEqual(self.core.get_evaluation_view("eval-parallel")["phase"], "succeeded")
        self.assertEqual(self.core.get_report("eval-parallel")["resolved_instances"], 3)

    def test_idempotent_submit_empty_patch_and_resolved_flow(self):
        body = self.payload("eval-1", "demo__repo-1", "demo__repo-2", patches={"demo__repo-2": ""})
        view = self.core.submit(body, idempotency_key="eval-1")
        self.assertEqual(view["phase"], "queued")
        self.assertEqual(view["counts"]["total"], 2)
        self.assertEqual(view["counts"]["pending"], 1)
        self.assertEqual(view["counts"]["empty_patch"], 1)
        # same request -> same evaluation, no duplicate
        self.assertEqual(self.core.submit(body, idempotency_key="eval-1")["evaluation_id"], "eval-1")
        with self.assertRaises(ServiceError) as ctx:
            self.core.submit({**body, "timeout_seconds": 99})
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.code, "IDEMPOTENCY_CONFLICT")
        self.core.tick()
        jobs = list(self.backend.jobs)
        self.assertEqual(len(jobs), 1)
        self.assertEqual(self.backend.created[0].image, "swebench/sweb.eval.x86_64.demo_1776_repo-1:latest")
        self.assertEqual(set(self.backend.created[0].bundle), {"entry.sh", "eval.sh", "patch.diff"})
        view = self.core.get_evaluation_view("eval-1")
        self.assertEqual(view["counts"]["running"], 1)
        self.assertEqual(view["phase"], "running")
        self.backend.finish(jobs[0], "succeeded", ok_log())
        self.clock.advance(3)
        self.core.tick()
        self.assertIsNone(self.core.get_evaluation_view("eval-1").get("error"))
        view = self.core.get_evaluation_view("eval-1")
        self.assertEqual(view["phase"], "succeeded")
        self.assertEqual(view["counts"]["resolved"], 1)
        self.assertEqual(view["counts"]["empty_patch"], 1)
        self.assertEqual(view["counts"]["error"], 0)
        report = self.core.get_report("eval-1")
        self.assertEqual(report["schema_version"], 2)
        self.assertEqual(report["total_instances"], 2)
        self.assertEqual(report["submitted_instances"], 2)
        self.assertEqual(report["resolved_instances"], 1)
        self.assertEqual(report["empty_patch_instances"], 1)
        self.assertEqual(report["resolved_ids"], ["demo__repo-1"])
        self.assertEqual(report["empty_patch_ids"], ["demo__repo-2"])
        self.assertEqual(len(self.backend.jobs), 0)
        self.assertIn(jobs[0], [c[0] for c in self.backend.cleaned])
        instances = self.core.list_instances_view("eval-1")["instances"]
        by_id = {i["instance_id"]: i for i in instances}
        self.assertEqual(by_id["demo__repo-1"]["outcome"], "resolved")
        self.assertEqual(by_id["demo__repo-2"]["outcome"], "empty_patch")
        self.assertEqual(by_id["demo__repo-1"]["attempts"], 1)
        self.assertIn("GRADER_PASS", self.core.get_logs("eval-1", "demo__repo-1"))

    def test_validation_errors(self):
        good = self.payload("eval-v", "demo__repo-1")
        cases = [
            ({**good, "unknown": 1}, "UNKNOWN_FIELDS"),
            ({**good, "evaluation_id": "../bad"}, "INVALID_EVALUATION_ID"),
            ({**good, "dataset": {"name": "x", "revision": self.settings.dataset_revision}}, "DATASET_NOT_AVAILABLE"),
            ({**good, "dataset": {"name": self.settings.dataset_name, "revision": "bad"}}, "DATASET_REVISION_MISMATCH"),
            ({**good, "predictions": [{"instance_id": "missing", "model_patch": "x"}]}, "INSTANCE_NOT_FOUND"),
            ({**good, "predictions": [good["predictions"][0], good["predictions"][0]]}, "DUPLICATE_PREDICTION"),
            ({**good, "predictions": [{"instance_id": "demo__repo-1", "model_patch": 3}]}, "INVALID_PREDICTION"),
            ({**good, "max_parallel": 0}, "INVALID_MAX_PARALLEL"),
            ({**good, "timeout_seconds": 0}, "INVALID_TIMEOUT"),
            ({**good, "instance_ids": ["missing"]}, "INSTANCE_NOT_FOUND"),
        ]
        for body, code in cases:
            with self.subTest(code=code):
                with self.assertRaises(ServiceError) as ctx:
                    self.core.submit(body)
                self.assertEqual(ctx.exception.code, code)

    def test_unresolved_error_timeout_and_infra_classification(self):
        body = self.payload(
            "eval-2",
            "demo__repo-1",
            "demo__repo-2",
            "demo__repo-3",
            max_parallel=3,
        )
        # max_parallel=3 is allowed (<=limit=4), global caps at 2 so third starts later.
        self.core.submit(body)
        self.core.tick()
        self.assertEqual(len(self.backend.jobs), 2)
        first, second = list(self.backend.jobs)
        self.backend.finish(first, "succeeded", ok_log("NO_PASS INFRA_ENV"))
        self.backend.finish(second, "succeeded", ok_log("NO_PASS AMBIG_FAIL"))
        self.core.tick()  # third starts, first/second finalize
        self.assertEqual(len(self.backend.jobs), 1)
        third = next(iter(self.backend.jobs))
        self.backend.finish(third, "succeeded", ok_log("NO_PASS"))
        self.core.tick()
        report = self.core.get_report("eval-2")
        self.assertEqual(report["resolved_instances"], 0)
        self.assertEqual(report["unresolved_instances"], 3)
        self.assertEqual(report["error_instances"], 0)
        self.assertEqual(report["infra_failure_instances"], 1)
        self.assertEqual(report["ambiguous_failure_instances"], 1)
        self.assertEqual(report["failure_reasons"]["demo__repo-1"], "environment_error")
        self.assertEqual(report["failure_reasons"]["demo__repo-2"], "ambiguous_error")
        self.assertEqual(self.core.get_evaluation_view("eval-2")["counts"]["infra_failure"], 1)

    def test_retry_on_infra_then_succeed_and_terminal_patch_apply_error(self):
        self.core.submit(self.payload("eval-3", "demo__repo-1"))
        self.core.tick()
        job1 = next(iter(self.backend.jobs))
        self.backend.finish(job1, "failed", "", reason="OOMKilled", message="out of memory")
        self.core.tick()
        inst = self.core.list_instances_view("eval-3")["instances"][0]
        # retry is scheduled immediately in the same tick
        self.assertEqual(inst["state"], "running")
        self.assertEqual(inst["attempts"], 2)
        self.assertEqual(len(self.backend.jobs), 1)
        job2 = next(iter(self.backend.jobs))
        self.assertTrue(job2.endswith("-2"))
        self.backend.finish(job2, "succeeded", ok_log())
        self.core.tick()
        self.assertEqual(self.core.get_report("eval-3")["resolved_instances"], 1)

        # patch apply failure is a terminal error, not retried
        self.core.submit(self.payload("eval-4", "demo__repo-2"))
        self.core.tick()
        job3 = next(iter(self.backend.jobs))
        self.backend.finish(job3, "succeeded", "__SWEBENCH_ENTRY__ patch_apply=failed\n")
        self.core.tick()
        report = self.core.get_report("eval-4")
        self.assertEqual(report["error_instances"], 1)
        self.assertEqual(report["failure_reasons"]["demo__repo-2"], "patch_apply_failed")

        # eval timeout sentinel -> timeout count and error_ids, no retry
        self.core.submit(self.payload("eval-5", "demo__repo-3"))
        self.core.tick()
        job4 = next(iter(self.backend.jobs))
        self.backend.finish(
            job4, "succeeded", "__SWEBENCH_ENTRY__ patch_apply=ok\n__SWEBENCH_ENTRY__ eval_exit_code=124 timed_out=true\n"
        )
        self.core.tick()
        report = self.core.get_report("eval-5")
        self.assertEqual(report["error_instances"], 1)
        self.assertEqual(report["failure_reasons"]["demo__repo-3"], "test_timeout")
        self.assertEqual(self.core.get_evaluation_view("eval-5")["counts"]["timeout"], 1)

    def test_cancel_cleans_running_pods_and_is_idempotent(self):
        self.core.submit(self.payload("eval-6", "demo__repo-1", "demo__repo-2", max_parallel=1))
        self.core.tick()
        self.assertEqual(len(self.backend.jobs), 1)
        view = self.core.cancel_evaluation("eval-6")
        self.assertEqual(view["phase"], "canceled")
        self.assertEqual(view["counts"]["pending"], 0)
        self.assertEqual(view["counts"]["running"], 0)
        self.assertEqual(len(self.backend.jobs), 0)
        self.assertEqual(self.core.cancel_evaluation("eval-6")["phase"], "canceled")
        self.core.tick()
        self.assertEqual(len(self.backend.jobs), 0)

    def test_orphan_gc_only_deletes_unowned_jobs(self):
        self.core.submit(self.payload("eval-7", "demo__repo-1"))
        self.core.tick()
        active = next(iter(self.backend.jobs))
        self.backend.orphans.add("sweb-orphan-job")
        self.core._gc_orphans()
        self.assertIn(active, self.backend.jobs)
        self.assertNotIn("sweb-orphan-job", self.backend.orphans)

    def test_report_unavailable_before_finish_and_missing_logs(self):
        self.core.submit(self.payload("eval-8", "demo__repo-1"))
        with self.assertRaises(ServiceError) as ctx:
            self.core.get_report("eval-8")
        self.assertEqual(ctx.exception.status_code, 409)
        with self.assertRaises(ServiceError) as ctx:
            self.core.get_logs("eval-8", "demo__repo-1")
        self.assertEqual(ctx.exception.code, "LOG_NOT_FOUND")
        with self.assertRaises(ServiceError) as ctx:
            self.core.get_evaluation_view("missing")
        self.assertEqual(ctx.exception.status_code, 404)


class LogStreamTests(CoreTestBase):
    def test_live_stream_is_per_instance_and_per_attempt(self) -> None:
        body = self.payload("eval-live", "demo__repo-1", "demo__repo-2")
        self.core.submit(body)
        self.core.tick()
        job1 = self.store.get_instance("eval-live", "demo__repo-1")["job_name"]
        job2 = self.store.get_instance("eval-live", "demo__repo-2")["job_name"]
        self.backend.jobs[job1]["logs"] = "alpha-1\n"
        self.backend.jobs[job2]["logs"] = "bravo-1\n"
        gen = self.core.stream_instance_logs(
            "eval-live", "demo__repo-1", attempt=1, follow=True,
            poll_interval=0.01, heartbeat_interval=0.05,
        )
        events = [next(gen), next(gen)]
        self.assertEqual(events[0]["type"], "meta")
        self.assertEqual(events[1]["type"], "log")
        self.assertEqual(events[1]["text"], "alpha-1\n")
        self.backend.jobs[job1]["logs"] = "alpha-1\nalpha-2\n"
        events = [next(gen)]
        self.assertEqual(events[0]["text"], "alpha-2\n")
        # Finish instance 1 and let the reconciler persist its log; the live
        # stream must terminate with a done event and never see bravo-1.
        self.backend.finish(job1, "succeeded", "alpha-1\nalpha-2\n" + ok_log())
        self.clock.advance(3)
        self.core.tick()
        tail = list(gen)
        combined = "".join(e.get("text", "") for e in [*events, *tail])
        self.assertNotIn("bravo-1", combined)
        self.assertEqual(tail[-1]["type"], "done")
        self.assertEqual(tail[-1]["attempt"], 1)
        # A stale attempt is rejected instead of mixing old/new attempt logs.
        stale = list(self.core.stream_instance_logs("eval-live", "demo__repo-1", attempt=0, follow=True, poll_interval=0.01))
        self.assertEqual(stale[-1]["reason"], "attempt_changed")
        self.assertEqual(stale[-1]["current_attempt"], 1)


class AsyncLogStreamTests(CoreTestBase):
    def test_async_log_streams_do_not_block_event_loop(self) -> None:
        # #419: slow K8s log reads from concurrent streams must run off the
        # FastAPI event loop (dedicated executor), keeping /readyz responsive.
        body = self.payload("eval-async", "demo__repo-1", "demo__repo-2")
        async_ids = ["demo__repo-1", "demo__repo-2"]
        self.core.submit(body)
        self.core.tick()
        orig_read = self.backend.read_logs

        def slow_read(job_name: str) -> str:
            time.sleep(0.06)
            return orig_read(job_name)

        self.backend.read_logs = slow_read  # type: ignore[method-assign]
        for idx, iid in enumerate(async_ids, start=1):
            job = self.store.get_instance("eval-async", iid)["job_name"]
            self.backend.jobs[job]["logs"] = f"async-{idx}\n"

        async def run() -> tuple[int, list[list[dict]]]:
            stop = False
            ticks = 0

            async def heartbeat() -> None:
                nonlocal ticks
                while not stop:
                    ticks += 1
                    await asyncio.sleep(0.01)

            ex = ThreadPoolExecutor(max_workers=2, thread_name_prefix="test-log-read")

            async def consume(iid: str) -> list[dict]:
                out: list[dict] = []
                async for event in self.core.stream_instance_logs_async(
                    "eval-async", iid, follow=False, poll_interval=0.01, executor=ex
                ):
                    out.append(event)
                return out

            hb = asyncio.create_task(heartbeat())
            try:
                results = await asyncio.gather(*(consume(iid) for iid in async_ids))
            finally:
                stop = True
                await hb
                ex.shutdown(wait=True)
            return ticks, results

        ticks, results = asyncio.run(run())
        self.assertGreater(ticks, 3, "event loop should keep turning while log reads run in executor")
        for idx, events in enumerate(results, start=1):
            self.assertEqual(events[0]["type"], "meta")
            log_text = "".join(e.get("text", "") for e in events if e["type"] == "log")
            self.assertEqual(log_text, f"async-{idx}\n")
            self.assertEqual(events[-1]["type"], "done")

    def test_ready_read_succeeds_while_another_connection_holds_write_lock(self) -> None:
        # #419: Store used to execute `PRAGMA journal_mode=WAL` on every
        # connection. That can wait behind the reconciler's write transaction
        # and stall /readyz's SQLite read. WAL is now set once at init; reads
        # must stay fast while a writer holds BEGIN IMMEDIATE.
        writer = sqlite3.connect(self.core.store.path, timeout=1.0)
        writer.execute("BEGIN IMMEDIATE")
        try:
            started = time.monotonic()
            rows = self.core.store.list_evaluations(timeout=0.2)
            elapsed = time.monotonic() - started
        finally:
            writer.rollback()
            writer.close()
        self.assertEqual(rows, [])
        self.assertLess(elapsed, 0.5, "ready read must not wait on journal_mode lock")

    def test_concurrent_log_streams_do_not_block_event_loop_or_healthz(self) -> None:
        # #441: logs/stream used to call validate_log_stream_target() (SQLite)
        # synchronously on the event loop. A slow SQLite open on NFS then froze
        # /healthz as well. Validation must run in a worker thread.
        body = self.payload("eval-stream-loop", "demo__repo-1", "demo__repo-2", "demo__repo-3")
        self.core.submit(body)
        self.core.tick()
        app = create_app(self.core, self.settings, start_worker=False)
        hdr = {"Authorization": "Bearer test-token"}
        orig_validate = self.core.validate_log_stream_target
        validate_threads: list[int] = []
        loop_threads: list[int] = []

        def slow_validate(evaluation_id: str, instance_id: str) -> None:
            validate_threads.append(threading.get_ident())
            time.sleep(0.25)  # simulate a stalled SQLite open on NFS
            orig_validate(evaluation_id, instance_id)

        self.core.validate_log_stream_target = slow_validate  # type: ignore[method-assign]
        self.addCleanup(setattr, self.core, "validate_log_stream_target", orig_validate)

        async def run() -> tuple[list[httpx.Response], list[float]]:
            loop_threads.append(threading.get_ident())
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                stop = False
                latencies: list[float] = []

                async def probe_healthz() -> None:
                    while not stop:
                        started = time.perf_counter()
                        response = await client.get("/healthz")
                        latencies.append(time.perf_counter() - started)
                        assert response.status_code == 200
                        await asyncio.sleep(0.01)

                async def open_stream(instance_id: str) -> httpx.Response:
                    return await client.get(
                        f"/v1/evaluations/eval-stream-loop/instances/{instance_id}/logs/stream?follow=false",
                        headers=hdr,
                    )

                probe = asyncio.create_task(probe_healthz())
                try:
                    responses = await asyncio.gather(
                        *(
                            open_stream(iid)
                            for iid in ["demo__repo-1", "demo__repo-2", "demo__repo-3", "demo__repo-1"]
                        )
                    )
                finally:
                    stop = True
                    await probe
                return responses, latencies

        responses, latencies = asyncio.run(run())
        for response in responses:
            self.assertEqual(response.status_code, 200, response.text)
            events = [json.loads(line) for line in response.text.splitlines() if line.strip()]
            self.assertEqual(events[0]["type"], "meta")
            self.assertEqual(events[-1]["type"], "done")
        self.assertTrue(validate_threads)
        self.assertTrue(
            set(validate_threads).isdisjoint(loop_threads),
            "logs/stream validation ran on the event loop thread",
        )
        self.assertTrue(latencies)
        self.assertLess(
            max(latencies),
            0.2,
            f"/healthz stalled behind concurrent log streams: max={max(latencies):.3f}s",
        )


class _FakePgCursor:
    """Translate PG placeholders back to SQLite to exercise the PG backend."""

    def __init__(self, conn: sqlite3.Connection):
        self._conn = conn
        self._rows: list[dict] = []

    @staticmethod
    def _translate(sql: str, sample) -> str:
        if isinstance(sample, dict):
            return re.sub(r"%\(([A-Za-z_][A-Za-z0-9_]*)\)s", r":\1", sql)
        if isinstance(sample, (list, tuple)):
            return sql.replace("%s", "?")
        return sql

    def execute(self, sql: str, params=None):
        if sql.strip().upper().startswith("SET "):
            return self
        if params is None and ";" in sql:
            self._conn.executescript(sql)
            return self
        cursor = self._conn.execute(self._translate(sql, params), params or [])
        self._rows = []
        if cursor.description:
            columns = [d[0] for d in cursor.description]
            self._rows = [dict(zip(columns, row)) for row in cursor.fetchall()]
        return self

    def executemany(self, sql: str, seq):
        sample = seq[0] if seq else None
        self._conn.executemany(self._translate(sql, sample), seq)
        return self

    def fetchone(self):
        return self._rows.pop(0) if self._rows else None

    def fetchall(self):
        rows = self._rows
        self._rows = []
        return rows


class _FakePgRaw:
    def __init__(self):
        self._conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.closed = False

    def cursor(self, cursor_factory=None):
        return _FakePgCursor(self._conn)

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        self.closed = True
        self._conn.close()


class PostgresStoreTests(unittest.TestCase):
    def test_pg_placeholder_translation(self) -> None:
        self.assertEqual(
            pg_sql("SELECT * FROM evaluations WHERE id=?", ("e1",)),
            "SELECT * FROM evaluations WHERE id=%s",
        )
        self.assertEqual(
            pg_sql(
                "INSERT INTO evaluations (id, phase) VALUES (:id, :phase)",
                {"id": "e1", "phase": "queued"},
            ),
            "INSERT INTO evaluations (id, phase) VALUES (%(id)s, %(phase)s)",
        )

    @unittest.skipIf(store_module.psycopg2 is None, "psycopg2 not installed")
    def test_postgres_store_roundtrip_and_connection_reuse(self) -> None:
        raws: list[_FakePgRaw] = []

        def fake_connect(dsn: str, **kwargs):
            raw = _FakePgRaw()
            raws.append(raw)
            return raw

        with patch("swebench_service.store.psycopg2.connect", side_effect=fake_connect):
            store = Store(database_url="postgresql://user:secret@db:5432/swebench")
            self.addCleanup(store.close)
            evaluation = {
                "id": "eval-pg",
                "request_hash": "hash",
                "phase": "queued",
                "dataset_name": "SWE-bench_Verified",
                "dataset_revision": "rev",
                "split": "test",
                "max_parallel": 4,
                "timeout_seconds": 1800,
                "predictions_json": "{}",
                "report_json": None,
                "error": None,
                "created_at": 1000.0,
                "updated_at": 1000.0,
                "started_at": None,
                "finished_at": None,
            }
            instance = {
                "evaluation_id": "eval-pg",
                "instance_id": "demo__repo-1",
                "seq": 1,
                "state": "pending",
                "outcome": None,
                "failure_reason": None,
                "job_name": None,
                "configmap_name": None,
                "pod_name": None,
                "created_at": 1000.0,
                "started_at": None,
                "finished_at": None,
                "duration_ms": None,
                "queue_wait_ms": None,
                "report_json": None,
                "log_path": None,
                "error": None,
            }
            store.create_evaluation(evaluation, [instance])
            self.assertEqual(store.get_evaluation("eval-pg")["phase"], "queued")
            self.assertEqual(store.get_evaluation("eval-pg")["max_parallel"], 4)
            self.assertEqual(len(store.list_instances("eval-pg")), 1)
            store.update_evaluation("eval-pg", phase="running")
            store.update_instance("eval-pg", "demo__repo-1", state="running", attempts=1)
            self.assertEqual(store.get_evaluation("eval-pg")["phase"], "running")
            inst = store.get_instance("eval-pg", "demo__repo-1")
            self.assertEqual(inst["state"], "running")
            self.assertEqual(inst["attempts"], 1)
            self.assertEqual(len(store.list_instances_by_state("running")), 1)
            self.assertEqual(store.count_state("eval-pg", "running"), 1)
            self.assertEqual(store.count_all_running(), 1)
            self.assertEqual(len(store.list_evaluations()), 1)
            # Sequential operations reuse the warm pooled PG connection.
            self.assertEqual(len(raws), 1)
            self.assertEqual(len(store._pool), 1)


@unittest.skipUnless(
    os.environ.get("SWEBENCH_TEST_DATABASE_URL"),
    "set SWEBENCH_TEST_DATABASE_URL to a disposable PostgreSQL database",
)
class PostgresIntegrationTests(CoreTestBase):
    """Real PostgreSQL roundtrip (run with SWEBENCH_TEST_DATABASE_URL)."""

    def setUp(self):
        if store_module.psycopg2 is None:
            self.skipTest("psycopg2 not installed")
        super().setUp()
        self._pg_dsn = os.environ["SWEBENCH_TEST_DATABASE_URL"]
        self.settings = replace(self.settings, database_url=self._pg_dsn)
        self.store = Store(database_url=self._pg_dsn)
        self.addCleanup(self.store.close)
        with self.store._connect() as conn:
            conn.execute("DELETE FROM instances")
            conn.execute("DELETE FROM evaluations")
        self.core = SweBenchCore(
            self.settings, self.dataset, self.store, self.backend, self.grader, clock=self.clock
        )

    def test_service_api_lifecycle_on_postgres(self) -> None:
        app = create_app(self.core, self.settings, start_worker=False)
        client = TestClient(app)
        hdr = {"Authorization": "Bearer test-token"}
        body = self.payload("eval-pg-api", "demo__repo-1")
        r = client.post("/v1/evaluations", json=body, headers=hdr)
        self.assertEqual(r.status_code, 202, r.text)
        self.core.tick()
        job = next(iter(self.backend.jobs))
        self.backend.finish(job, "succeeded", ok_log())
        self.core.tick()
        self.assertEqual(
            client.get("/v1/evaluations/eval-pg-api", headers=hdr).json()["phase"], "succeeded"
        )
        report = client.get("/v1/evaluations/eval-pg-api/report", headers=hdr)
        self.assertEqual(report.status_code, 200)
        instances = client.get("/v1/evaluations/eval-pg-api/instances", headers=hdr).json()
        self.assertEqual(instances["instances"][0]["outcome"], "resolved")
        stream = client.get(
            "/v1/evaluations/eval-pg-api/instances/demo__repo-1/logs/stream?follow=false",
            headers=hdr,
        )
        self.assertEqual(stream.status_code, 200)
        events = [json.loads(line) for line in stream.text.splitlines() if line.strip()]
        self.assertEqual(events[0]["type"], "meta")
        self.assertEqual(events[-1]["type"], "done")
        ready = client.get("/readyz")
        self.assertEqual(ready.status_code, 200, ready.text)
        self.assertEqual(ready.json()["database"], "postgresql")

    def test_postgres_store_concurrent_access(self) -> None:
        self.core.submit(self.payload("eval-pg-conc", "demo__repo-1", "demo__repo-2"))
        self.core.tick()
        errors: list[Exception] = []

        def worker(n: int) -> None:
            try:
                for i in range(10):
                    self.store.update_instance("eval-pg-conc", "demo__repo-1", error=f"w{n}-{i}")
                    self.store.get_instance("eval-pg-conc", "demo__repo-1")
                    self.store.list_evaluations(timeout=5)
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(n,)) for n in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
        self.assertEqual(errors, [])
        inst = self.store.get_instance("eval-pg-conc", "demo__repo-1")
        self.assertTrue(str(inst["error"]).startswith("w"))
        self.assertEqual(self.store.count_state("eval-pg-conc", "running"), 2)


class StorePoolTests(CoreTestBase):
    def test_sequential_store_operations_reuse_warm_connection(self) -> None:
        # #441: every Store op used to sqlite3.connect() on the NFS state file.
        # A small connection pool keeps steady-state requests off that path.
        original_connect = sqlite3.connect
        calls = 0

        def counting_connect(*args, **kwargs):
            nonlocal calls
            calls += 1
            return original_connect(*args, **kwargs)

        with patch("swebench_service.store.sqlite3.connect", side_effect=counting_connect):
            for _ in range(10):
                self.store.list_evaluations()
                self.store.get_evaluation("missing")
                self.store.list_instances("missing")
        self.assertEqual(calls, 0, "sequential Store operations should reuse pooled connections")

    def test_store_close_releases_idle_connections(self) -> None:
        with self.store._pool_lock:
            self.assertTrue(self.store._pool)
            conn = self.store._pool[0]
        self.store.close()
        with self.assertRaises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")


class LivenessServerTests(unittest.TestCase):
    def test_liveness_serves_healthz_on_dedicated_thread_and_port(self) -> None:
        server = LivenessServer("127.0.0.1", 0, "test-version")
        server.start()
        self.addCleanup(server.stop)
        self.assertGreater(server.port, 0)
        with urllib.request.urlopen(f"http://127.0.0.1:{server.port}/healthz", timeout=2) as response:
            self.assertEqual(response.status, 200)
            body = json.loads(response.read().decode("utf-8"))
        self.assertEqual(
            body, {"status": "ok", "service": "swe-bench-service", "version": "test-version"}
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"http://127.0.0.1:{server.port}/readyz", timeout=2)
        self.assertEqual(ctx.exception.code, 404)

    def test_filesystem_type_detection_flags_network_storage(self) -> None:
        mounts = (
            "overlay / overlay rw,relatime 0 0\n"
            "/dev/sda1 /var/lib ext4 rw,relatime 0 0\n"
            "192.0.2.6:/private/app/argus/data/swe-bench-state "
            "/var/lib/swebench-service nfs4 rw,hard,noac,noatime 0 0\n"
            "tmpfs /tmp tmpfs rw 0 0\n"
            "server:/x /mnt/new\\040dir nfs rw 0 0\n"
        )
        self.assertEqual(filesystem_type_from_mounts(mounts, "/var/lib/swebench-service"), "nfs4")
        self.assertEqual(filesystem_type_from_mounts(mounts, "/var/lib/swebench-service/logs"), "nfs4")
        self.assertEqual(filesystem_type_from_mounts(mounts, "/var/lib/other"), "ext4")
        self.assertEqual(filesystem_type_from_mounts(mounts, "/tmp/x"), "tmpfs")
        self.assertEqual(filesystem_type_from_mounts(mounts, "/mnt/new dir/file"), "nfs")
        self.assertTrue(is_network_filesystem("nfs4"))
        self.assertTrue(is_network_filesystem("cifs"))
        self.assertFalse(is_network_filesystem("ext4"))
        self.assertFalse(is_network_filesystem(None))


class RolloutGCTests(CoreTestBase):
    def setUp(self):
        super().setUp()
        self.rollouts = RolloutManager(self.settings, self.dataset, self.backend, clock=self.clock)

    def test_reaps_stale_orphans_and_keeps_active_or_recent_pods(self) -> None:
        rollout_id = "t:1:1:demo__repo-1"
        self.rollouts.create({"rollout_id": rollout_id, "instance_id": "demo__repo-1"})
        active = RolloutManager.pod_name(rollout_id)
        old = "swe-rollout-oldorphan"
        recent = "swe-rollout-recent"
        now = self.clock()
        self.backend.rollout_pods[old] = {
            "status": RolloutPodStatus("running"), "created_at": now - 8000,
        }
        self.backend.rollout_pods[recent] = {
            "status": RolloutPodStatus("running"), "created_at": now - 100,
        }
        removed = self.rollouts.reap_stale()
        self.assertEqual(removed, 1)
        self.assertIn(old, self.backend.rollout_deleted)
        self.assertNotIn(active, self.backend.rollout_deleted)
        self.assertNotIn(recent, self.backend.rollout_deleted)
        # Runner crashed and never called DELETE: after idle TTL the in-memory
        # session is stale too and its Pod is reclaimed.
        self.clock.advance(8000)
        self.rollouts.reap_stale()
        self.assertIn(active, self.backend.rollout_deleted)
        self.assertNotIn(active, self.backend.rollout_pods)

    def test_reaps_legacy_rollout_pods_after_service_restart(self) -> None:
        # A fresh manager has no session state; Pods older than TTL (e.g.
        # leftovers from an earlier service instance) are deleted.
        old = "swe-rollout-legacy"
        self.backend.rollout_pods[old] = {
            "status": RolloutPodStatus("running"), "created_at": self.clock() - 9000,
        }
        fresh = RolloutManager(self.settings, self.dataset, self.backend, clock=self.clock)
        self.assertEqual(fresh.reap_stale(), 1)
        self.assertIn(old, self.backend.rollout_deleted)


class BundleAndRenderTests(unittest.TestCase):
    def test_swe_bench_service_role_grants_configmap_list(self) -> None:
        # #423: real K8s rejected ConfigMap creation with "cannot list
        # configmaps"; chart Role must include list in addition to CRUD.
        root = Path(__file__).resolve().parents[3]
        templates = [
            root / "deploy" / "charts" / "argus" / "templates" / "swe-bench-service.yaml",
            root / "tools" / "swe-bench-service" / "deploy" / "rbac.yaml",
        ]
        marker = 'resources: ["configmaps"]'
        for template in templates:
            text = template.read_text(encoding="utf-8")
            idx = text.index(marker)
            rule = text[idx:idx + 260]
            for verb in ("create", "get", "list", "update", "delete"):
                self.assertIn(f'"{verb}"', rule, f"{template.name} configmaps RBAC 缺少 {verb}: {rule}")

    def test_chart_and_manifest_liveness_use_dedicated_health_port(self) -> None:
        # #441: liveness must not share uvicorn's event-loop port; chart and
        # standalone manifest probe the dedicated health port 8081.
        root = Path(__file__).resolve().parents[3]
        chart = root / "deploy" / "charts" / "argus" / "templates" / "swe-bench-service.yaml"
        manifest = root / "tools" / "swe-bench-service" / "deploy" / "deployment.yaml"
        chart_text = chart.read_text(encoding="utf-8")
        self.assertIn('SWEBENCH_HEALTH_PORT: "8081"', chart_text)
        self.assertIn("name: health\n              containerPort: 8081", chart_text)
        self.assertIn("port: health", chart_text)
        self.assertIn("SWEBENCH_DATABASE_URL", chart_text)
        self.assertIn("$s.database.existingSecret", chart_text)
        self.assertIn("$s.networkPolicy.databasePort", chart_text)
        manifest_text = manifest.read_text(encoding="utf-8")
        self.assertIn("name: health\n              containerPort: 8081", manifest_text)
        self.assertIn("{ path: /healthz, port: health }", manifest_text)
        self.assertIn("SWEBENCH_DATABASE_URL", manifest_text)

    def test_parse_sentinel_merges_fields_across_lines(self):
        fields = parse_entry_sentinel(
            "x\n__SWEBENCH_ENTRY__ patch_apply=ok\n__SWEBENCH_ENTRY__ eval_exit_code=0 timed_out=false\n"
        )
        self.assertEqual(fields, {"patch_apply": "ok", "eval_exit_code": "0", "timed_out": "false"})

    def test_rewrite_image_prefix(self):
        self.assertEqual(
            rewrite_image_ref(
                "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest",
                "harbor.example.com/dockerhub-proxy/",
            ),
            "harbor.example.com/dockerhub-proxy/swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest",
        )
        self.assertEqual(rewrite_image_ref("x/y:1", ""), "x/y:1")
        self.assertEqual(rewrite_image_ref("harbor.example.com/p/x/y:1", "harbor.example.com/p"), "harbor.example.com/p/x/y:1")

    def test_job_and_configmap_render(self):
        settings = Settings(
            service_token="t",
            namespace="argus-swe",
            image_prefix="harbor.local/swebench/",
            worker_cpu_request="750m",
            worker_cpu_limit="3",
            worker_memory_request="2Gi",
            worker_memory_limit="8Gi",
            worker_ephemeral_request="3Gi",
            worker_ephemeral_limit="30Gi",
            worker_node_selector={"kubernetes.io/hostname": "node-a"},
            worker_runtime_class="kata",
            image_pull_secrets=("regcred",),
            timeout_grace_seconds=120,
        )
        spec = InstanceJobSpec(
            evaluation_id="eval-1",
            instance_id="demo__repo-1",
            instance_hash="abcdef0123",
            evaluation_hash="1234567890",
            attempt=2,
            image="swebench/sweb.eval.x86_64.demo_1776_repo-1:latest",
            job_name="sweb-1234567890-abcdef0123-2",
            configmap_name="sweb-b-1234567890-abcdef0123-2",
            timeout_seconds=1800,
            bundle={"entry.sh": "e", "eval.sh": "s", "patch.diff": "p"},
        )
        body = render_job_body(spec, settings)
        self.assertEqual(body["metadata"]["namespace"], "argus-swe")
        self.assertEqual(body["spec"]["backoffLimit"], 0)
        self.assertEqual(body["spec"]["activeDeadlineSeconds"], 1920)
        pod = body["spec"]["template"]["spec"]
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertFalse(pod["enableServiceLinks"])
        self.assertEqual(pod["runtimeClassName"], "kata")
        self.assertEqual(pod["imagePullSecrets"], [{"name": "regcred"}])
        self.assertEqual(pod["nodeSelector"], {"kubernetes.io/hostname": "node-a"})
        c = pod["containers"][0]
        self.assertEqual(c["image"], "harbor.local/swebench/swebench/sweb.eval.x86_64.demo_1776_repo-1:latest")
        self.assertEqual(c["resources"]["requests"]["cpu"], "750m")
        self.assertEqual(c["resources"]["limits"]["memory"], "8Gi")
        self.assertEqual(c["command"], ["/bin/bash", "/swe/entry.sh"])
        self.assertEqual(c["volumeMounts"][0]["mountPath"], "/swe")
        self.assertTrue(c["volumeMounts"][0]["readOnly"])
        self.assertEqual(pod["volumes"][0]["configMap"]["name"], spec.configmap_name)
        self.assertEqual(parse_entry_sentinel("__SWEBENCH_ENTRY__ patch_apply=ok")["patch_apply"], "ok")

    def test_bundle_size_and_missing_patch(self):
        class Grader:
            def eval_script(self, instance):
                return "#!/bin/bash\necho hi\n"
        with self.assertRaises(Exception):
            build_bundle(
                {"image_assets": {"test_patch": [{"path": "a.png"}]}},
                {"model_patch": "x"},
                Grader(),
                999999,
            )
        from swebench_service.bundle import BundleError
        with self.assertRaises(BundleError):
            build_bundle({}, {"model_patch": ""}, Grader(), 999999)
        with self.assertRaises(BundleError):
            build_bundle({}, {"model_patch": "x"}, Grader(), 10)
        data = build_bundle({}, {"model_patch": "diff"}, Grader(), 999999)
        self.assertIn("__SWEBENCH_ENTRY__", data["entry.sh"])
        self.assertIn("SWE_TEST_TIMEOUT", data["entry.sh"])


class AppApiTests(CoreTestBase):
    def setUp(self):
        super().setUp()
        self.app = create_app(self.core, self.settings, start_worker=False)
        self.client = TestClient(self.app)

    def test_auth_and_api_lifecycle(self):
        r = self.client.get("/healthz")
        self.assertEqual(r.status_code, 200)
        body = self.payload("eval-api", "demo__repo-1")
        self.assertEqual(self.client.post("/v1/evaluations", json=body).status_code, 401)
        hdr = {"Authorization": "Bearer test-token"}
        r = self.client.post("/v1/evaluations", json=body, headers={**hdr, "Idempotency-Key": "eval-api"})
        self.assertEqual(r.status_code, 202, r.text)
        r = self.client.get("/v1/evaluations/eval-api", headers=hdr)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["phase"], "queued")
        r = self.client.get("/v1/evaluations/eval-api/report", headers=hdr)
        self.assertEqual(r.status_code, 409)
        self.assertEqual(r.json()["error"]["code"], "EVALUATION_NOT_FINISHED")
        self.core.tick()
        job = next(iter(self.backend.jobs))
        self.backend.finish(job, "succeeded", ok_log())
        self.core.tick()
        self.assertEqual(self.client.get("/v1/evaluations/eval-api/report", headers=hdr).status_code, 200)
        logs = self.client.get("/v1/evaluations/eval-api/instances/demo__repo-1/logs", headers=hdr)
        self.assertEqual(logs.status_code, 200)
        self.assertIn("GRADER_PASS", logs.text)
        instances = self.client.get("/v1/evaluations/eval-api/instances", headers=hdr).json()
        self.assertEqual(instances["instances"][0]["outcome"], "resolved")
        metrics = self.client.get("/metrics").text
        self.assertIn("swebench_service_requests_total", metrics)
        self.assertIn('path="/v1/evaluations"', metrics)
        self.assertIn("swebench_instances_total", metrics)
        self.assertEqual(self.client.get("/metrics").status_code, 200)
        # docs endpoints no token don't leak; token never appears in response/logs
        self.assertNotIn("test-token", r.text)
        self.assertEqual(self.client.delete("/v1/evaluations/eval-api", headers=hdr).status_code, 200)
        self.assertEqual(self.client.get("/readyz").status_code, 200)

    def test_error_response_shape_and_cancel(self):
        hdr = {"Authorization": "Bearer test-token"}
        bad = self.payload("eval-bad", "demo__repo-1")
        bad["max_parallel"] = 0
        r = self.client.post("/v1/evaluations", json=bad, headers=hdr)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()["error"]["code"], "INVALID_MAX_PARALLEL")
        body = self.payload("eval-api-cancel", "demo__repo-1", "demo__repo-2")
        self.assertEqual(self.client.post("/v1/evaluations", json=body, headers=hdr).status_code, 202)
        self.core.tick()
        r = self.client.delete("/v1/evaluations/eval-api-cancel", headers=hdr)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["phase"], "canceled")

    def test_invalid_token(self):
        r = self.client.get("/v1/evaluations/foo", headers={"Authorization": "Bearer wrong"})
        self.assertEqual(r.status_code, 401)

    def test_readyz_remains_responsive_under_database_writer_lock(self) -> None:
        # #419 reopened: /readyz must answer within probe timeout instead of
        # blocking uvicorn's event loop behind the reconciler's SQLite writer.
        writer = sqlite3.connect(self.core.store.path, timeout=1.0)
        writer.execute("BEGIN IMMEDIATE")
        try:
            started = time.monotonic()
            r = self.client.get("/readyz")
            elapsed = time.monotonic() - started
            h = self.client.get("/healthz")
        finally:
            writer.rollback()
            writer.close()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertLess(elapsed, 1.5, f"/readyz 被阻塞 {elapsed:.2f}s")
        self.assertEqual(h.status_code, 200)

    def test_readyz_reports_ready_when_database_check_is_transiently_busy(self) -> None:
        # #419 reopen: under evaluation writes a bounded check may observe
        # SQLITE_BUSY/timeout. That is transient; K8s probe should get 200
        # (with db=busy) instead of a readiness 503 flap.
        original = self.core.store.list_evaluations

        def locked(timeout: float = 30.0):
            raise sqlite3.OperationalError("database is locked")

        self.core.store.list_evaluations = locked  # type: ignore[method-assign]
        try:
            r = self.client.get("/readyz")
        finally:
            self.core.store.list_evaluations = original  # type: ignore[method-assign]
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["status"], "ready")
        self.assertEqual(body.get("db"), "busy")

    def test_log_stream_api_terminal_events_and_errors(self):
        hdr = {"Authorization": "Bearer test-token"}
        body = self.payload("eval-stream-api", "demo__repo-1", "demo__repo-2")
        self.assertEqual(self.client.post("/v1/evaluations", json=body, headers=hdr).status_code, 202)
        self.core.tick()
        jobs = list(self.backend.jobs)
        self.backend.finish(jobs[0], "succeeded", "alpha-output\n" + ok_log())
        self.backend.finish(jobs[1], "succeeded", "bravo-output\n" + ok_log())
        self.core.tick()
        r = self.client.get(
            "/v1/evaluations/eval-stream-api/instances/demo__repo-1/logs/stream",
            headers=hdr,
        )
        self.assertEqual(r.status_code, 200)
        self.assertIn("application/x-ndjson", r.headers["content-type"])
        events = [json.loads(line) for line in r.text.splitlines() if line.strip()]
        self.assertEqual(events[0]["type"], "meta")
        self.assertEqual(events[0]["attempt"], 1)
        text = "".join(e["text"] for e in events if e["type"] == "log")
        self.assertIn("alpha-output", text)
        self.assertNotIn("bravo-output", text)
        done = events[-1]
        self.assertEqual(done["type"], "done")
        self.assertEqual(done["outcome"], "resolved")
        self.assertEqual(self.client.get(
            "/v1/evaluations/eval-stream-api/instances/demo__repo-1/logs/stream"
        ).status_code, 401)
        self.assertEqual(self.client.get(
            "/v1/evaluations/missing/instances/demo__repo-1/logs/stream", headers=hdr
        ).status_code, 404)

    def test_readyz_reports_network_state_filesystem_warning(self) -> None:
        # #441: SQLite state on NFS must be surfaced in startup logs and /readyz.
        with patch("swebench_service.app.detect_filesystem_type", return_value="nfs4"):
            with self.assertLogs("swebench_service", level="WARNING") as logs:
                app = create_app(self.core, self.settings, start_worker=False)
        self.assertTrue(any("nfs4" in line for line in logs.output))
        client = TestClient(app)
        r = client.get("/readyz")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["state_filesystem"], "nfs4")
        self.assertEqual(body["database"], "sqlite")
        self.assertTrue(any("network filesystem" in w for w in body.get("warnings", [])))

    def test_readyz_reports_postgresql_backend_and_network_warning(self) -> None:
        settings = replace(self.settings, database_url="postgresql://u:p@db:5432/swebench")
        with patch("swebench_service.app.detect_filesystem_type", return_value="nfs4"):
            with self.assertLogs("swebench_service", level="WARNING") as logs:
                app = create_app(self.core, settings, start_worker=False)
        self.assertTrue(any("PostgreSQL" in line for line in logs.output))
        r = TestClient(app).get("/readyz")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["database"], "postgresql")
        self.assertEqual(body["state_filesystem"], "nfs4")
        self.assertTrue(any("log/report" in w for w in body.get("warnings", [])))

    def test_lifespan_starts_dedicated_liveness_port(self) -> None:
        # #441: liveness must not depend on uvicorn's event loop; lifespan
        # starts a separate /healthz listener that kubelet probes.
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        settings = replace(self.settings, health_port=port)
        app = create_app(self.core, settings, start_worker=False)
        with TestClient(app) as client:
            self.assertEqual(client.get("/healthz").status_code, 200)
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/healthz", timeout=2
            ) as response:
                self.assertEqual(response.status, 200)
                body = json.loads(response.read().decode("utf-8"))
            self.assertEqual(body["status"], "ok")
        with self.assertRaises(urllib.error.URLError):
            urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=0.5)

    def test_rollout_session_api_and_pod_exec(self):
        hdr = {"Authorization": "Bearer test-token"}
        body = {"rollout_id": "task:1:1:demo__repo-1", "instance_id": "demo__repo-1"}
        r = self.client.post("/v1/rollout-sessions", json=body)
        self.assertEqual(r.status_code, 401)
        r = self.client.post("/v1/rollout-sessions", json=body, headers=hdr)
        self.assertEqual(r.status_code, 202, r.text)
        view = r.json()
        self.assertEqual(view["phase"], "running")
        pod_name = view["pod_name"]
        self.assertEqual(len(self.backend.rollout_created), 1)
        spec = self.backend.rollout_created[0]
        self.assertEqual(spec.image, "swebench/sweb.eval.x86_64.demo_1776_repo-1:latest")
        self.assertEqual(spec.pod_name, pod_name)
        # idempotent create reuses the deterministic pod
        self.assertEqual(self.client.post("/v1/rollout-sessions", json=body, headers=hdr).status_code, 202)
        self.assertEqual(len(self.backend.rollout_created), 2)
        self.assertEqual(len(self.backend.rollout_pods), 1)
        r = self.client.post(
            f"/v1/rollout-sessions/{body['rollout_id']}/exec",
            json={"command": "git status --short", "cwd": "/testbed", "timeout_seconds": 30},
            headers=hdr,
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["returncode"], 0)
        self.assertEqual(self.backend.rollout_execs[-1]["command"], "git status --short")
        self.assertEqual(self.backend.rollout_execs[-1]["cwd"], "/testbed")
        # invalid cwd/unknown session are rejected
        self.assertEqual(
            self.client.post(
                f"/v1/rollout-sessions/{body['rollout_id']}/exec",
                json={"command": "id", "cwd": "/etc"},
                headers=hdr,
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.post("/v1/rollout-sessions/missing/exec", json={"command": "id"}, headers=hdr).status_code,
            404,
        )
        self.assertEqual(self.client.get(f"/v1/rollout-sessions/{body['rollout_id']}", headers=hdr).status_code, 200)
        r = self.client.delete(f"/v1/rollout-sessions/{body['rollout_id']}", headers=hdr)
        self.assertEqual(r.status_code, 200)
        self.assertIn(pod_name, self.backend.rollout_deleted)
        self.assertEqual(self.client.get(f"/v1/rollout-sessions/{body['rollout_id']}", headers=hdr).status_code, 404)


class JobStatusReadTests(unittest.TestCase):
    def test_get_job_status_reads_main_job_resource(self) -> None:
        """Real clusters may deny jobs/status while allowing get on jobs."""
        backend = KubernetesJobBackend.__new__(KubernetesJobBackend)
        backend.settings = SimpleNamespace(namespace="argus-swe", job_not_found_grace_seconds=60)
        core = MagicMock()
        core.list_namespaced_pod.return_value = SimpleNamespace(items=[])
        batch = MagicMock()
        batch.read_namespaced_job.return_value = SimpleNamespace(
            status=SimpleNamespace(
                conditions=[SimpleNamespace(type="Complete", status="True", message="done")],
                active=None,
                start_time=None,
            )
        )
        backend._apis = lambda: (core, batch)
        backend._api_exception = Exception
        backend._is_not_found = lambda exc: False
        status = backend.get_job_status("sweb-test")
        self.assertEqual(status.state, "succeeded")
        batch.read_namespaced_job.assert_called_once_with("sweb-test", "argus-swe")
        batch.read_namespaced_job_status.assert_not_called()


class KubernetesClientIsolationTests(unittest.TestCase):
    def test_api_clients_are_thread_local_and_reset_after_websocket_exec(self) -> None:
        # #431: sharing CoreV1Api/ApiClient across concurrent rollout exec and
        # REST calls corrupted kubernetes-client websocket state. Each thread
        # must get its own clients and a thread must get fresh clients after
        # a websocket exec drops them.
        class FakeModule:
            def __init__(self) -> None:
                self.lock = threading.Lock()
                self.created: list[tuple[str, object]] = []

            def _make(self, kind: str):
                obj = object()
                with self.lock:
                    self.created.append((kind, obj))
                return obj

            def CoreV1Api(self):
                return self._make("core")

            def BatchV1Api(self):
                return self._make("batch")

        backend = KubernetesJobBackend.__new__(KubernetesJobBackend)
        backend.settings = SimpleNamespace(namespace="argus-swe")
        backend._local = threading.local()
        backend._init_lock = threading.Lock()
        backend._client_module = FakeModule()
        backend._api_exception = Exception
        results: dict[str, tuple[int, int, int]] = {}

        def worker(name: str) -> None:
            core1, batch1 = backend._apis()
            core2, batch2 = backend._apis()
            self.assertIs(core1, core2)
            self.assertIs(batch1, batch2)
            backend._discard_local_apis()
            core3, batch3 = backend._apis()
            self.assertIsNot(core1, core3)
            self.assertIsNot(batch1, batch3)
            results[name] = (id(core1), id(batch1), id(core3))

        threads = [threading.Thread(target=worker, args=(f"t{i}",)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)
        self.assertEqual(len(results), 4)
        self.assertEqual(len({v[0] for v in results.values()}), 4, "threads must not share CoreV1Api")
        self.assertEqual(len({v[1] for v in results.values()}), 4, "threads must not share BatchV1Api")
        self.assertTrue(all(v[0] != v[2] for v in results.values()), "discard must force fresh client")


class ConfigTests(unittest.TestCase):
    def test_rollout_pod_injects_offline_pip_env(self):
        spec = RolloutPodSpec(
            rollout_id="r-offline",
            rollout_hash="abcd1234",
            instance_id="django__django-12039",
            instance_hash="efgh5678",
            image="swebench/sweb.eval.x86_64.django_1776_django-12039:latest",
            pod_name="swe-rollout-abcd1234",
            timeout_seconds=600,
        )
        pod = render_rollout_pod_body(spec, Settings(service_token="tok"))
        env_map = {item["name"]: item["value"] for item in pod["spec"]["containers"][0].get("env", [])}
        self.assertEqual(env_map.get("PIP_NO_INDEX"), "1")
        self.assertEqual(env_map.get("PIP_DISABLE_PIP_VERSION_CHECK"), "1")
        self.assertEqual(env_map.get("PIP_RETRIES"), "0")
        self.assertEqual(env_map.get("UV_OFFLINE"), "1")

    def test_settings_from_env_and_validate(self):
        import os
        old = dict(os.environ)
        try:
            os.environ.update(
                {
                    "SWEBENCH_SERVICE_TOKEN": "tok",
                    "SWEBENCH_IMAGE_PREFIX": "harbor.example.com/proxy/",
                    "SWEBENCH_MAX_CONCURRENT_PODS": "3",
                    "SWEBENCH_WORKER_NODE_SELECTOR": '{"kubernetes.io/hostname":"n1"}',
                    "SWEBENCH_DATABASE_URL": "postgresql://u:p@db:5432/swebench",
                }
            )
            s = Settings.from_env()
            self.assertEqual(s.image_prefix, "harbor.example.com/proxy/")
            self.assertEqual(s.max_concurrent_pods, 3)
            self.assertEqual(s.worker_node_selector, {"kubernetes.io/hostname": "n1"})
            self.assertEqual(s.database_url, "postgresql://u:p@db:5432/swebench")
        finally:
            os.environ.clear()
            os.environ.update(old)
        with self.assertRaises(Exception):
            Settings(service_token="").validate()
        with self.assertRaises(Exception):
            Settings(service_token="x", default_max_parallel=99, max_parallel_limit=10).validate()
        with self.assertRaises(Exception):
            Settings(service_token="x", health_port=8080).validate()
        with self.assertRaises(Exception):
            Settings(service_token="x", database_url="sqlite:///tmp/x").validate()
        with self.assertRaises(Exception):
            Settings(service_token="x", database_url="mysql://u:p@db/x").validate()


if __name__ == "__main__":
    unittest.main(verbosity=2)
