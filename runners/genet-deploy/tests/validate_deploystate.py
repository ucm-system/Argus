#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
deploy-state.json 独立校验器 —— 逐条对齐 server/internal/deploystate/deploystate.go 的
Parse/validate（不依赖 Go 工具链，供冒烟测试在 bash 里调用）：

  - 必须是合法 JSON 对象（Go encoding/json 拒绝 NaN/Infinity，这里同样拒绝）；
  - phase 必填且 ∈ {queued, accepted, deploying, ready, blocked}；
  - release_name 非空时必须匹配 ^[a-z][a-z0-9-]{0,52}$；
  - waited_seconds / pods[].restarts / queue.pending|inqueue|running 非负；
  - queue 任务级字段（与 deploystate.go 对齐）：position 为 null 或正整数；waiting_seconds /
    total_queued 非负；phase/status/name/pool_type/block_reason/pod_group_name/observed_at/
    source 单行且不超长；observed_at 为 RFC3339；conditions 最多 16 条、字段单行且不超长；
  - exports 键匹配 ^[A-Za-z_][A-Za-z0-9_]*$ 且值不含换行（§5.12）；
  - 未知字段放行（前向兼容，execution §9.5）——本工具同样不拒绝未知字段。

用法：python validate_deploystate.py <deploy-state.json>
退出码：0 = deploystate.Parse 可通过；1 = 会被 Parse 拒绝（打印原因）。
"""
import json
import re
import sys

PHASES = {"queued", "accepted", "deploying", "ready", "blocked"}
REL_RE = re.compile(r"^[a-z][a-z0-9-]{0,52}$")
ENVKEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def fail(msg):
    print(f"INVALID: {msg}")
    sys.exit(1)


def main():
    if len(sys.argv) != 2:
        print("usage: validate_deploystate.py <deploy-state.json>")
        sys.exit(1)
    try:
        with open(sys.argv[1], "rb") as f:
            raw = f.read()
    except OSError as e:
        fail(f"read: {e}")
    if not raw.strip():
        fail("deploy-state.json is empty")
    try:
        doc = json.loads(raw.decode("utf-8"),
                         parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
    except (ValueError, UnicodeDecodeError) as e:
        fail(f"decode: {e}")
    if not isinstance(doc, dict):
        fail("not a JSON object")

    phase = doc.get("phase")
    if phase not in PHASES:
        fail(f"phase {phase!r} not in {sorted(PHASES)}")

    rel = doc.get("release_name", "")
    if rel and not REL_RE.match(rel):
        fail(f"release_name {rel!r} does not match ^[a-z][a-z0-9-]{{0,52}}$")

    waited = doc.get("waited_seconds", 0)
    if not isinstance(waited, int) or waited < 0:
        fail(f"waited_seconds {waited!r} is negative / not an integer")

    pods = doc.get("pods") or []
    if not isinstance(pods, list):
        fail("pods is not a list")
    for i, p in enumerate(pods):
        if not str(p.get("name", "")).strip():
            fail(f"pods[{i}].name is empty")
        if p.get("restarts", 0) < 0:
            fail(f"pods[{i}].restarts is negative")

    q = doc.get("queue")
    if q is not None:
        if not isinstance(q, dict):
            fail("queue is not an object")
        for k in ("pending", "inqueue", "running"):
            if q.get(k, 0) < 0:
                fail(f"queue.{k} is negative")
        pos = q.get("position")
        if pos is not None:
            if isinstance(pos, bool) or not isinstance(pos, int) or pos <= 0:
                fail(f"queue.position {pos!r} must be null or a positive integer")
        for k in ("waiting_seconds", "total_queued"):
            v = q.get(k)
            if v is not None:
                if isinstance(v, bool) or not isinstance(v, int) or v < 0:
                    fail(f"queue.{k} {v!r} must be a non-negative integer")
        for k, maxlen in (("phase", 256), ("status", 64), ("name", 256), ("pool_type", 64),
                          ("block_reason", 1024), ("pod_group_name", 256),
                          ("observed_at", 256), ("source", 256)):
            v = q.get(k)
            if v is not None:
                if not isinstance(v, str):
                    fail(f"queue.{k} is not a string")
                if "\n" in v or "\r" in v:
                    fail(f"queue.{k} contains a newline")
                if len(v) > maxlen:
                    fail(f"queue.{k} exceeds {maxlen} characters")
        obs = q.get("observed_at") or ""
        if obs and not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})", obs):
            fail(f"queue.observed_at {obs!r} is not RFC3339")
        conds = q.get("conditions")
        if conds is not None:
            if not isinstance(conds, list):
                fail("queue.conditions is not a list")
            if len(conds) > 16:
                fail(f"queue.conditions has {len(conds)} entries (>16)")
            for i, c in enumerate(conds):
                if not isinstance(c, dict):
                    fail(f"queue.conditions[{i}] is not an object")
                for k, maxlen in (("type", 64), ("status", 64), ("reason", 128), ("message", 512)):
                    v = c.get(k, "")
                    if not isinstance(v, str):
                        fail(f"queue.conditions[{i}].{k} is not a string")
                    if "\n" in v or "\r" in v:
                        fail(f"queue.conditions[{i}].{k} contains a newline")
                    if len(v) > maxlen:
                        fail(f"queue.conditions[{i}].{k} exceeds {maxlen} characters")

    exports = doc.get("exports") or {}
    if not isinstance(exports, dict):
        fail("exports is not an object")
    for k, v in exports.items():
        if not ENVKEY_RE.match(k):
            fail(f"exports key {k!r} is not a valid env name")
        if "\n" in v or "\r" in v:
            fail(f"exports[{k}] contains a newline")

    failure = doc.get("failure")
    if failure is not None:
        if not isinstance(failure, dict):
            fail("failure is not an object")
        if failure.get("code") not in ("DEPLOY_FAILED", "DEPLOY_BLOCKED"):
            fail(f"failure.code {failure.get('code')!r} not in {{DEPLOY_FAILED, DEPLOY_BLOCKED}}")

    # identity（可选，issue #310 审计）：task_id 非空；user_label 是脱敏 K8s label value
    # （小写、无 ':'、<=63，与 deploystate.go identityUserLabelPattern 对齐）。
    ident = doc.get("identity")
    if ident is not None:
        if not isinstance(ident, dict):
            fail("identity is not an object")
        if not str(ident.get("task_id", "")).strip():
            fail("identity.task_id is empty")
        ul = str(ident.get("user_label", ""))
        if len(ul) > 63 or not re.fullmatch(r"[a-z0-9]([a-z0-9._-]*[a-z0-9])?", ul):
            fail(f"identity.user_label {ul!r} is not a sanitized K8s label value (issue #310)")

    # model_path 展示字段（issue #315B）：值不含换行（与 deploystate.go 对齐）。
    for k in ("model_path", "model_path_source", "served_model_name"):
        v = doc.get(k)
        if v is not None and ("\n" in str(v) or "\r" in str(v)):
            fail(f"{k} contains a newline")
    # issue #394：排队完成后的就绪等待锚点（可选，RFC3339）
    qda = doc.get("queue_done_at")
    if qda is not None:
        if not isinstance(qda, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})", qda):
            fail(f"queue_done_at {qda!r} is not RFC3339")

    print(f"OK: deploy-state.json passes deploystate.Parse-equivalent validation "
          f"(phase={phase}, release_name={rel or '-'}, waited={waited}s, "
          f"pods={len(pods)}, failure={failure.get('code') if failure else 'none'})")


if __name__ == "__main__":
    main()
